from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from .. import collection, models, schemas
from ..database import get_db

router = APIRouter(prefix="/api/platforms", tags=["collection"])


@router.get("/{platform_id}/collection", response_model=schemas.CollectionReport)
def compare_collection(platform_id: int, db: Session = Depends(get_db)):
    platform = db.get(models.Platform, platform_id)
    if not platform:
        raise HTTPException(status_code=404, detail="Platform not found")
    try:
        report = collection.compare(platform)
    except collection.CollectionError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    # Contents are more reliable than names, so correct what the scan guessed.
    japanese_by_path = report["japanese_by_path"]
    for game in platform.games:
        if game.rom_path in japanese_by_path:
            game.japanese = japanese_by_path[game.rom_path]
    db.commit()
    return report
