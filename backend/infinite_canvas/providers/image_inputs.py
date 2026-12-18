"""Checks shared by image transports before submitting a generation."""
from fastapi import HTTPException


def invalid_image():
    # Background runs persist the exception detail as text. Keep a stable,
    # localizable reason without leaking the file path or any signed URL.
    return HTTPException(status_code=422, detail="reference_image_unavailable")


def checked_references(references, maximum, *, required=False):
    """Preserve duplicate references and their numbering, or reject the entire edit."""
    refs = references or []
    if required and not refs:
        raise invalid_image()
    if len(refs) > maximum:
        raise HTTPException(status_code=422, detail={
            "code": "input_maximum", "field": "image", "maximum": maximum, "actual": len(refs),
        })
    for ref in refs:
        url = ref.get("url") if isinstance(ref, dict) else getattr(ref, "url", None)
        if not isinstance(url, str) or not url.strip():
            raise invalid_image()
    return refs
