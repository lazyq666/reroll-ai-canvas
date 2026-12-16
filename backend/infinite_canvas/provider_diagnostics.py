"""Bounded, public diagnostics for provider failures in Agent receipts."""

import json


# Provider payloads may echo secrets, prompts, URLs and local paths in *any*
# field. Only these known public values may cross the Agent API boundary.
_UNSUPPORTED_TRANSPARENCY = "Transparent background is not supported for this model."
_PUBLIC_PROVIDER_FIELDS = {
    "code": ("provider_code", {
        "invalid_value", "invalid_parameter", "duplicate_parameter", "unsupported_parameter", "unsupported_value",
        "invalid_request_error", "model_not_found", "content_policy_violation",
        "rate_limit_exceeded", "insufficient_quota", "invalid_api_key", "server_error",
    }),
    "type": ("provider_type", {
        "image_generation_user_error", "invalid_request_error", "permission_error",
        "rate_limit_error", "authentication_error", "insufficient_quota", "server_error",
    }),
    "param": ("param", {
        "background", "quality", "size", "output_format", "output_compression", "n",
        "model", "prompt", "image", "mask", "resolution", "aspect_ratio", "duration",
    }),
}


def public_failure_details(status_code, detail):
    """Keep safe fields from structured or prefixed JSON errors, never free text."""
    if not isinstance(status_code, int) or not 400 <= status_code <= 599:
        if isinstance(detail, str):
            reason = detail.partition(":")[0]
            if reason in {"provider_network_timeout", "provider_connection_interrupted"}:
                return {"reason": reason}
        return {}
    details = {"http_status": status_code}
    if isinstance(detail, str):
        if status_code == 409 and detail.startswith("Antigravity CLI 账号已全部停用"):
            return {**details, "reason": "agy_accounts_disabled"}
        if status_code == 429 and detail.startswith("Antigravity CLI 额度已用尽"):
            return {**details, "reason": "agy_quota_exhausted"}
        if status_code == 429 and detail.startswith(
            "Gemini HTTP 429 RESOURCE_EXHAUSTED · Your project has exceeded its monthly spending cap"
        ):
            return {**details, "reason": "monthly_spending_cap"}
        # HTTP adapters may prefix the JSON with the provider and HTTP status.
        start = detail.find("{")
        if start < 0 or len(detail) - start > 8192:
            return details
        try:
            detail = json.loads(detail[start:])
        except (ValueError, RecursionError):
            return details
    error = detail.get("error", detail) if isinstance(detail, dict) else None
    if isinstance(error, dict):
        for key, (name, allowed) in _PUBLIC_PROVIDER_FIELDS.items():
            value = error.get(key)
            if isinstance(value, str) and value in allowed:
                details[name] = value
        if error.get("message") == _UNSUPPORTED_TRANSPARENCY:
            details.update(reason="transparency_unsupported", provider_message=_UNSUPPORTED_TRANSPARENCY)
    return details
