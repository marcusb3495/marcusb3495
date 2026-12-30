"""Compares a platform's ROM folder with the No-Intro list of known releases.

Files are identified by CRC32, so badly named files are still recognised, and
well-named but altered ones are reported as such. Nothing on disk is changed.
"""

import os
import re
import time
import zipfile
import zlib
from dataclasses import dataclass, field
from typing import Callable, Iterator, Optional
from urllib.parse import quote

import requests

from . import models
from .database import DATA_DIR
from .scanner import find_rom_files, is_japanese

DATS_DIR = os.path.join(DATA_DIR, "dats")
_DAT_URL = (
    "https://raw.githubusercontent.com/libretro/libretro-database/master/metadat/no-intro/"
)
_DAT_MAX_AGE_SECONDS = 30 * 24 * 3600


@dataclass(frozen=True)
class System:
    dat_name: str
    # ROM extensions that only this system uses.
    extensions: frozenset[str]
    # Size of the header in front of the game data, 0 if there is none. Headers
    # differ between copies of the same game, so files are matched without it too.
    header_size: Callable[[bytes], int]


# Keyed by EmulatorJS core, which identifies platforms that only list .zip.
_SYSTEMS = {
    "nes": System(
        "Nintendo - Nintendo Entertainment System",
        frozenset({".nes", ".unh"}),
        lambda data: 16 if data.startswith(b"NES\x1a") else 0,
    ),
    "snes": System(
        "Nintendo - Super Nintendo Entertainment System",
        frozenset({".sfc", ".smc", ".swc", ".fig"}),
        # Left by old cartridge copiers; the games themselves are whole KiBs.
        lambda data: 512 if len(data) % 1024 == 512 else 0,
    ),
}


def _system_for(platform: models.Platform, extensions: list[str]) -> Optional[System]:
    for system in _SYSTEMS.values():
        if system.extensions.intersection(extensions):
            return system
    return _SYSTEMS.get(platform.browser_core or "")

_WANTED_REGIONS = {"USA", "Europe", "United Kingdom", "World"}
_LANGUAGES_RE = re.compile(r"[A-Z][a-z](-[A-Z]{2})?(,[A-Z][a-z](-[A-Z]{2})?)*")
_TAG_RE = re.compile(r"\(([^)]*)\)")
# Never sold as a cartridge at the time.
_NOT_RETAIL_RE = re.compile(
    r"Aftermarket|Proto|Beta|Demo|Sample|Pirate|Program|Hack|Promo|Test|Kiosk|Competition|Enhancement Chip|"
    # Modern re-releases of games already listed under their original entry.
    r"Virtual Console|Evercade|Collect|Museum|e-Reader|Animal Crossing|Retro-Bit|Limited Run|"
    r"Switch|Steam|Digital|iam8bit|Capcom Town|Capcom Classics|Classic Mini|Disney Classic|"
    r"Anthology|Anniversary|Piko|Broke Studio|Red Art|QUByte|Toaplan|Pixel Heart|Star Fox|"
    r"Strictly Limited|Ratalaika|Retro Room",
    re.IGNORECASE,
)
# GoodNES-style markers for hacks, bad dumps, translations and so on.
_ALTERED_RE = re.compile(r"\[(?!!\])[^\]]*\]|\(Hack[^)]*\)", re.IGNORECASE)


class CollectionError(Exception):
    pass


@dataclass
class Release:
    name: str  # e.g. "Castlevania (USA) (Rev 1)"
    title: str  # e.g. "Castlevania"
    regions: tuple[str, ...]
    wanted: bool
    unlicensed: bool


@dataclass
class _Game:
    title: str
    unlicensed: bool
    regions: set[str] = field(default_factory=set)
    verified: list[str] = field(default_factory=list)
    unverified: list[str] = field(default_factory=list)


def _parse_release(name: str) -> Release:
    tags = _TAG_RE.findall(name)
    regions = tuple(tags[0].split(", ")) if tags else ()
    extra = tags[1:]
    in_english = all("En" in t.split(",") for t in extra if _LANGUAGES_RE.fullmatch(t))
    retail = not any(_NOT_RETAIL_RE.search(t) for t in extra)
    return Release(
        name=name,
        title=name.split(" (")[0],
        regions=regions,
        wanted=bool(_WANTED_REGIONS.intersection(regions)) and in_english and retail,
        unlicensed="Unl" in extra,
    )


def parse_dat(text: str) -> dict[int, Release]:
    """Maps CRC32 -> release for every ROM in a clrmamepro-format DAT."""
    by_crc: dict[int, Release] = {}
    for name, crc in re.findall(r'rom \( name "(.*?)" size \d+ crc ([0-9A-Fa-f]{8})', text):
        release = _parse_release(os.path.splitext(name)[0])
        key = int(crc, 16)
        # Identical dumps can be listed twice (say, original and re-release).
        if key not in by_crc or (release.wanted and not by_crc[key].wanted):
            by_crc[key] = release
    return by_crc


def _title_key(title: str) -> str:
    title = re.sub(r"[\(\[].*", "", title).lower().replace("&", " and ")
    # "Addams Family, The - Fester's Quest" and "The Addams Family ..." match.
    title = re.sub(r",\s*(the|a|an)\b", " ", title)
    title = re.sub(r"^(the|a|an)\s+", "", title.strip())
    return re.sub(r"[^a-z0-9]+", "", title)


def _load_dat(system: System) -> str:
    os.makedirs(DATS_DIR, exist_ok=True)
    path = os.path.join(DATS_DIR, f"{system.dat_name}.dat")
    cached = os.path.isfile(path)
    if not cached or time.time() - os.path.getmtime(path) > _DAT_MAX_AGE_SECONDS:
        try:
            resp = requests.get(_DAT_URL + quote(f"{system.dat_name}.dat"), timeout=60)
            resp.raise_for_status()
            if not parse_dat(resp.content.decode("utf-8")):
                raise ValueError("the downloaded list was empty")
            with open(path + ".tmp", "wb") as f:
                f.write(resp.content)
            os.replace(path + ".tmp", path)
        except (requests.RequestException, ValueError) as exc:
            if not cached:
                raise CollectionError(f"Couldn't download the No-Intro game list: {exc}") from exc
    with open(path, encoding="utf-8") as f:
        return f.read()


def _rom_images(path: str) -> Iterator[bytes]:
    if path.lower().endswith(".zip"):
        with zipfile.ZipFile(path) as archive:
            for info in archive.infolist():
                if not info.is_dir():
                    yield archive.read(info)
    else:
        with open(path, "rb") as f:
            yield f.read()


def _identify(path: str, system: System, by_crc: dict[int, Release]) -> Optional[Release]:
    try:
        for data in _rom_images(path):
            candidates = [data]
            header_size = system.header_size(data)
            if header_size:
                candidates.append(data[header_size:])
            for candidate in candidates:
                release = by_crc.get(zlib.crc32(candidate))
                if release:
                    return release
    except (OSError, zipfile.BadZipFile, RuntimeError, NotImplementedError):
        pass  # unreadable or encrypted: fall back to the file name
    return None


def compare(platform: models.Platform) -> dict:
    extensions = [e.strip().lower() for e in platform.extensions.split(",") if e.strip()]
    system = _system_for(platform, extensions)
    if not system:
        raise CollectionError(
            f"Comparing isn't available for {platform.name} yet - only NES and SNES so far."
        )
    if not os.path.isdir(platform.folder_path):
        raise CollectionError(f"ROM folder not found: {platform.folder_path}")

    text = _load_dat(system)
    by_crc = parse_dat(text)
    version = re.search(r'^\s*version "(.*?)"', text, re.MULTILINE)

    games: dict[str, _Game] = {}
    for release in by_crc.values():
        if release.wanted:
            game = games.setdefault(
                _title_key(release.title), _Game(release.title, release.unlicensed)
            )
            game.unlicensed = game.unlicensed and release.unlicensed
            game.regions.update(_WANTED_REGIONS.intersection(release.regions))

    other: list[dict] = []
    japanese_by_path: dict[str, bool] = {}  # only files identified by content
    files = find_rom_files(platform.folder_path, extensions)
    for path in files:
        filename = os.path.basename(path)
        release = _identify(path, system, by_crc)
        if release:
            japanese_by_path[path] = not release.wanted and is_japanese(release.name)
        if release and release.wanted:
            games[_title_key(release.title)].verified.append(filename)
        elif release:
            kind = "japan" if is_japanese(release.name) else "other"
            other.append({"file": filename, "kind": kind, "identified_as": release.name})
        elif is_japanese(filename):
            other.append({"file": filename, "kind": "japan", "identified_as": None})
        else:
            stem = os.path.splitext(filename)[0]
            game = None if _ALTERED_RE.search(stem) else games.get(_title_key(stem))
            if game:
                game.unverified.append(filename)
            else:
                other.append({"file": filename, "kind": "unknown", "identified_as": None})

    def status(game: _Game) -> str:
        if game.verified:
            return "have"
        return "unverified" if game.unverified else "missing"

    return {
        "platform_id": platform.id,
        "platform_name": platform.name,
        "list_version": version.group(1) if version else None,
        "files_checked": len(files),
        "games": sorted(
            (
                {
                    "title": g.title,
                    "regions": sorted(g.regions),
                    "unlicensed": g.unlicensed,
                    "status": status(g),
                    "files": g.verified + g.unverified,
                }
                for g in games.values()
            ),
            key=lambda g: g["title"].lower(),
        ),
        "japanese_by_path": japanese_by_path,
        "other_files": sorted(other, key=lambda o: o["file"].lower()),
    }
