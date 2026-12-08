"""Provider implementations extracted from the application entrypoint.

Callers use :class:`ProviderRegistry`. This file is a compact compatibility
export; vendor implementations and their typed ports live in focused modules.
"""
from __future__ import annotations

import asyncio
import base64
import datetime
import functools
import glob
import hashlib
import hmac
import html
import ipaddress
import json
import math
import mimetypes
import os
import random
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
import zipfile
from fractions import Fraction
from io import BytesIO
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx
import requests
from fastapi import HTTPException
from PIL import Image, ImageOps

# Defaults used in function signatures must exist before runtime ports are
# wired.  These are protocol constants, not application configuration.
VOLCENGINE_ARK_ASSET_HOST = "open.volcengineapi.com"
VOLCENGINE_ARK_ASSET_SERVICE = "ark"
VOLCENGINE_ARK_ASSET_REGION = "cn-beijing"
VOLCENGINE_ARK_ASSET_VERSION = "2024-01-01"
try:
    CODEX_DEFAULT_TIMEOUT = max(
        30, min(3600, int(os.getenv("CODEX_CLI_TIMEOUT", "900")))
    )
except Exception:
    CODEX_DEFAULT_TIMEOUT = 900
try:
    GEMINI_CLI_DEFAULT_TIMEOUT = max(
        30, min(3600, int(os.getenv("GEMINI_CLI_TIMEOUT", "900")))
    )
except Exception:
    GEMINI_CLI_DEFAULT_TIMEOUT = 900
try:
    JIMENG_DEFAULT_POLL_SECONDS = max(
        1, min(3600, int(os.getenv("JIMENG_POLL_SECONDS", "900")))
    )
except Exception:
    JIMENG_DEFAULT_POLL_SECONDS = 900

MOVED_PROVIDER_FUNCTIONS = ('_collect_video_url', '_responses_wrap', '_volc_hmac', '_yuli_model_norm', 'agnes_video_dimensions', 'agnes_video_frame_count', 'agnes_video_image_url', 'antigravity_cli_winget_candidates', 'api_headers', 'api_key_from_payload', 'apimart_avatar_asset_type', 'apimart_size_resolution', 'apimart_upload_file_payload', 'apimart_upload_payload_from_bytes', 'apimart_upload_post', 'apimart_upload_raw_file_payload', 'apimart_veo31_aspect', 'apimart_veo31_duration', 'apimart_veo31_model', 'apimart_veo31_resolution', 'apimart_video_duration', 'apimart_video_reference_error', 'apimart_video_size', 'apply_agnes_model_defaults', 'apply_trusted_asset_prompt_index', 'avatar_platform_for_provider', 'chat_prompt_size_override', 'check_apimart_avatar_task', 'check_volcengine_avatar_task', 'classify_upstream_model', 'codex_chat_prompt', 'codex_chat_text', 'codex_cli_executable', 'codex_decode_output', 'codex_env_value', 'codex_help', 'codex_model_for_exec', 'codex_models_payload', 'codex_output_url_from_path', 'codex_postprocess_image_to_requested_size', 'codex_prepare_local_media', 'codex_reference_paths', 'codex_status', 'codex_timeout', 'decode_utf16_auto', 'decode_wsl_output', 'detect_image_request_mode', 'effective_image_request_mode', 'effective_protocol', 'extract_apimart_asset_url', 'extract_apimart_avatar_asset_uri', 'extract_image', 'extract_image_flexible', 'extract_images', 'extract_task_id', 'extract_task_id_from_text', 'fetch_image_task_payload', 'fetch_models_from_upstream', 'fetch_upstream_models', 'fetch_upstream_models_from_payload', 'friendly_chat_error_detail', 'friendly_image_error_detail', 'gemini_cli_chat_prompt', 'gemini_cli_chat_text', 'gemini_cli_display_name', 'gemini_cli_env_value', 'gemini_cli_executable', 'gemini_cli_help', 'gemini_cli_image_size_instruction', 'gemini_cli_image_timeout', 'gemini_cli_model', 'gemini_cli_models_payload', 'gemini_cli_parse_stdout', 'gemini_cli_reference_note', 'gemini_cli_reference_paths', 'gemini_cli_status', 'gemini_cli_text_from_raw', 'gemini_cli_timeout', 'gemini_endpoint_url', 'gemini_image_config', 'gemini_model_name', 'gemini_openai_chat_base_url', 'gemini_reference_part', 'generate_agnes_video', 'generate_codex_provider_image', 'generate_codex_provider_image_via_gpt_image_2_skill', 'generate_gemini_cli_provider_image', 'generate_gemini_provider_image', 'generate_http_provider_image', 'generate_http_provider_video', 'generate_jimeng_provider_image', 'generate_jimeng_video', 'generate_lingjing_openai_video', 'generate_volcengine_provider_image', 'generate_yuli_openai_video', 'gpt_image_2_size_error_message', 'gpt_image_2_size_exceeds_supported', 'gpt_image_2_skill_access_token', 'gpt_image_2_skill_api_key', 'gpt_image_2_skill_auth_file', 'gpt_image_2_skill_auth_json', 'gpt_image_2_skill_executable', 'gpt_image_2_skill_failure_message', 'gpt_image_2_skill_model_arg', 'gpt_image_2_skill_prompt_arg', 'gpt_image_2_skill_provider_args', 'gpt_image_2_skill_size_arg', 'httpx_request_with_transient_retries', 'humanize_video_task_failure', 'image_output_meta', 'image_payload_from_string', 'image_task_data', 'image_task_fail_reason', 'image_task_status', 'image_task_url_for_provider', 'images_api_unsupported', 'invalid_video_image_preview', 'is_agnes_provider', 'is_antigravity_cli', 'is_apimart_provider', 'is_apimart_veo31_model', 'is_codex_provider', 'is_fhl_provider', 'is_gemini_cli_provider', 'is_gemini_provider', 'is_gpt_image_2_model', 'is_jimeng_provider', 'is_lingjing_provider', 'is_transient_tls_error', 'is_volcengine_provider', 'is_volcengine_seedream_model', 'is_yuli_provider', 'jimeng_append_model_resolution_args', 'jimeng_clean_wsl_stderr', 'jimeng_cli_executable', 'jimeng_cli_path_arg', 'jimeng_cli_version', 'jimeng_collect_media_values', 'jimeng_command', 'jimeng_credit', 'jimeng_decode_cli_output', 'jimeng_env_value', 'jimeng_extract_json', 'jimeng_failure_reason', 'jimeng_help', 'jimeng_image_model_version', 'jimeng_image_resolution', 'jimeng_local_output_url', 'jimeng_login_qr_from_text', 'jimeng_login_reader', 'jimeng_login_start', 'jimeng_login_status', 'jimeng_login_text', 'jimeng_logout', 'jimeng_native_cli_executable', 'jimeng_normalize_image_model', 'jimeng_output_values', 'jimeng_parse_version', 'jimeng_pending_payload', 'jimeng_poll_seconds', 'jimeng_prepare_local_media', 'jimeng_query_result', 'jimeng_queue_info', 'jimeng_ratio_from_size', 'jimeng_status', 'jimeng_store_output_value', 'jimeng_store_outputs', 'jimeng_submit_id', 'jimeng_transition_duration', 'jimeng_use_wsl', 'jimeng_video_duration', 'jimeng_video_duration_range', 'jimeng_video_model_version', 'jimeng_video_ratio_arg', 'jimeng_video_ref_role', 'jimeng_video_ref_url', 'jimeng_video_resolution', 'jimeng_video_resolution_arg', 'jimeng_wsl_base_args', 'jimeng_wsl_dreamina_available', 'jimeng_wsl_executable', 'lingjing_openai_video_model', 'local_asset_public_url', 'local_media_path_for_cloud_upload', 'local_video_path_for_cloud_upload', 'log_net_error', 'looks_like_generated_image_url', 'looks_like_html_response', 'looks_like_image_base64', 'looks_like_vision_chat_model', 'normalize_apimart_video_reference', 'normalize_gpt_image_2_size', 'normalize_model_name_map', 'normalize_model_protocols', 'normalize_volcengine_size', 'openai_compat_root_for_probe', 'openai_video_proxy_local_image_path', 'openai_video_proxy_public_reference_url', 'parse_error_payload_text', 'parse_gpt_image_2_skill_output', 'parse_size_pair', 'parse_upstream_models', 'post_openai_responses', 'post_openai_responses_stream', 'preferred_chat_model', 'probe_async_endpoint', 'probe_openai_compat_bearer_endpoint', 'probe_openai_models_endpoint', 'probe_volcengine_auto_detect', 'probe_volcengine_task_endpoint', 'protocol_from_payload', 'provider_protocol', 'provider_supports_avatar', 'public_base_url', 'public_media_url_suffix', 'resolve_chat_provider', 'responses_image_size_instruction', 'responses_input_image_url', 'responses_no_image_detail', 'responses_output_text_image', 'responses_proxy_tool_size', 'run_codex_cli', 'run_gemini_cli', 'run_jimeng_cli', 'save_ai_image_to_output', 'save_remote_video_to_output', 'selected_model', 'snap_size_to_multiple', 'sse_event', 'submit_apimart_avatar_asset', 'submit_volcengine_avatar_asset', 'test_http_provider_connection', 'text_delta_from_chat_chunk', 'text_from_chat_response', 'unwrap_apimart_response', 'upload_audio_for_apimart', 'upload_image_for_apimart', 'upload_local_video_to_cloud', 'upload_local_video_to_temp_sh', 'upload_media_for_apimart', 'upload_video_for_apimart', 'upload_video_to_litterbox', 'upload_video_to_temp_sh', 'upstream_model_headers', 'upstream_models_url', 'valid_apimart_video_image_input', 'valid_video_image_input', 'video_api_root', 'video_output_urls', 'video_submit_url_candidates', 'video_task_url_candidates', 'volcengine_ark_asset_call', 'volcengine_default_model_payload', 'volcengine_endpoint_url', 'volcengine_ensure_asset_group', 'volcengine_image_payload', 'volcengine_public_asset_url', 'volcengine_sign_v4_headers', 'volcengine_task_probe_url', 'volcengine_video_prompt_text', 'wait_for_agnes_video_task', 'wait_for_image_task', 'wait_for_video_task', 'windows_path_to_wsl', 'wsl_path_to_windows', 'yuli_fetch_reference_bytes', 'yuli_is_veo_openai_model', 'yuli_openai_model_name', 'yuli_openai_size', 'yuli_video_seconds')

_CATEGORY_EXPORTS = {'gpt_image_2_size_exceeds_supported': 'cli_impl', 'is_jimeng_provider': 'cli_impl', 'is_codex_provider': 'cli_impl', 'is_gemini_cli_provider': 'cli_impl', 'jimeng_env_value': 'cli_impl', 'gpt_image_2_size_error_message': 'cli_impl', 'generate_jimeng_video': 'cli_impl', 'codex_models_payload': 'cli_impl', 'codex_timeout': 'cli_impl', 'gemini_cli_models_payload': 'cli_impl', 'gemini_cli_image_size_instruction': 'cli_impl', 'jimeng_submit_id': 'cli_impl', 'codex_output_url_from_path': 'cli_impl', 'gemini_cli_reference_paths': 'cli_impl', 'gpt_image_2_skill_access_token': 'cli_impl', 'gpt_image_2_skill_failure_message': 'cli_impl', 'jimeng_cli_path_arg': 'cli_impl', 'codex_postprocess_image_to_requested_size': 'cli_impl', 'jimeng_decode_cli_output': 'cli_impl', 'gpt_image_2_skill_prompt_arg': 'cli_impl', 'jimeng_collect_media_values': 'cli_impl', 'antigravity_cli_winget_candidates': 'cli_impl', 'gemini_cli_executable': 'cli_impl', 'jimeng_prepare_local_media': 'cli_impl', 'codex_env_value': 'cli_impl', 'jimeng_append_model_resolution_args': 'cli_impl', 'generate_codex_provider_image': 'cli_impl', 'jimeng_use_wsl': 'cli_impl', 'jimeng_video_ref_role': 'cli_impl', 'gemini_cli_text_from_raw': 'cli_impl', 'codex_model_for_exec': 'cli_impl', 'codex_decode_output': 'cli_impl', 'jimeng_video_duration_range': 'cli_impl', 'jimeng_image_resolution': 'cli_impl', 'jimeng_cli_version': 'cli_impl', 'jimeng_clean_wsl_stderr': 'cli_impl', 'jimeng_video_model_version': 'cli_impl', 'jimeng_parse_version': 'cli_impl', 'jimeng_local_output_url': 'cli_impl', 'jimeng_wsl_base_args': 'cli_impl', 'gemini_cli_chat_prompt': 'cli_impl', 'generate_codex_provider_image_via_gpt_image_2_skill': 'cli_impl', 'jimeng_video_resolution': 'cli_impl', 'codex_reference_paths': 'cli_impl', 'jimeng_video_resolution_arg': 'cli_impl', 'generate_jimeng_provider_image': 'cli_impl', 'windows_path_to_wsl': 'cli_impl', 'gemini_cli_parse_stdout': 'cli_impl', 'jimeng_poll_seconds': 'cli_impl', 'jimeng_login_qr_from_text': 'cli_impl', 'gpt_image_2_skill_model_arg': 'cli_impl', 'gemini_cli_display_name': 'cli_impl', 'jimeng_login_text': 'cli_impl', 'jimeng_wsl_dreamina_available': 'cli_impl', 'jimeng_wsl_executable': 'cli_impl', 'gpt_image_2_skill_size_arg': 'cli_impl', 'jimeng_image_model_version': 'cli_impl', 'codex_cli_executable': 'cli_impl', 'generate_gemini_cli_provider_image': 'cli_impl', 'jimeng_cli_executable': 'cli_impl', 'wsl_path_to_windows': 'cli_impl', 'gpt_image_2_skill_auth_json': 'cli_impl', 'decode_utf16_auto': 'cli_impl', 'jimeng_store_output_value': 'cli_impl', 'gemini_cli_reference_note': 'cli_impl', 'jimeng_store_outputs': 'cli_impl', 'codex_chat_text': 'cli_impl', 'jimeng_command': 'cli_impl', 'gpt_image_2_skill_provider_args': 'cli_impl', 'jimeng_ratio_from_size': 'cli_impl', 'jimeng_login_reader': 'cli_impl', 'jimeng_video_duration': 'cli_impl', 'codex_prepare_local_media': 'cli_impl', 'jimeng_video_ref_url': 'cli_impl', 'gpt_image_2_skill_api_key': 'cli_impl', 'gemini_cli_model': 'cli_impl', 'gpt_image_2_skill_auth_file': 'cli_impl', 'jimeng_transition_duration': 'cli_impl', 'gpt_image_2_skill_executable': 'cli_impl', 'jimeng_pending_payload': 'cli_impl', 'gemini_cli_image_timeout': 'cli_impl', 'decode_wsl_output': 'cli_impl', 'gemini_cli_timeout': 'cli_impl', 'jimeng_queue_info': 'cli_impl', 'jimeng_failure_reason': 'cli_impl', 'jimeng_extract_json': 'cli_impl', 'jimeng_query_result': 'cli_impl', 'gemini_cli_env_value': 'cli_impl', 'jimeng_normalize_image_model': 'cli_impl', 'jimeng_output_values': 'cli_impl', 'gemini_cli_chat_text': 'cli_impl', 'codex_chat_prompt': 'cli_impl', 'jimeng_video_ratio_arg': 'cli_impl', 'jimeng_native_cli_executable': 'cli_impl', 'jimeng_login_status': 'cli_impl', 'jimeng_login_start': 'cli_impl', 'jimeng_credit': 'cli_impl', 'jimeng_logout': 'cli_impl', 'codex_help': 'cli_impl', 'gemini_cli_status': 'cli_impl', 'jimeng_help': 'cli_impl', 'gemini_cli_help': 'cli_impl', 'jimeng_status': 'cli_impl', 'codex_status': 'cli_impl', 'parse_size_pair': 'http_impl', 'probe_volcengine_auto_detect': 'inspection_impl', 'detect_image_request_mode': 'http_impl', 'gemini_reference_part': 'http_impl', 'probe_openai_compat_bearer_endpoint': 'inspection_impl', 'video_task_url_candidates': 'http_impl', 'yuli_video_seconds': 'http_impl', 'volcengine_task_probe_url': 'http_impl', 'is_fhl_provider': 'http_impl', 'preferred_chat_model': 'http_impl', 'volcengine_ensure_asset_group': 'http_impl', 'api_key_from_payload': 'inspection_impl', 'classify_upstream_model': 'inspection_impl', 'video_submit_url_candidates': 'http_impl', 'apimart_veo31_aspect': 'http_impl', 'httpx_request_with_transient_retries': 'http_impl', 'valid_apimart_video_image_input': 'http_impl', 'check_volcengine_avatar_task': 'http_impl', 'normalize_volcengine_size': 'http_impl', 'wait_for_video_task': 'http_impl', 'post_openai_responses': 'http_impl', 'parse_upstream_models': 'inspection_impl', 'normalize_model_protocols': 'http_impl', 'volcengine_sign_v4_headers': 'http_impl', 'volcengine_endpoint_url': 'http_impl', 'responses_input_image_url': 'http_impl', 'responses_no_image_detail': 'http_impl', 'looks_like_vision_chat_model': 'http_impl', 'check_apimart_avatar_task': 'http_impl', 'upload_local_video_to_temp_sh': 'http_impl', 'extract_apimart_avatar_asset_uri': 'http_impl', 'video_api_root': 'http_impl', 'image_task_url_for_provider': 'http_impl', 'apimart_upload_file_payload': 'http_impl', 'is_apimart_veo31_model': 'http_impl', 'images_api_unsupported': 'http_impl', 'gemini_model_name': 'http_impl', 'invalid_video_image_preview': 'http_impl', 'volcengine_default_model_payload': 'inspection_impl', 'resolve_chat_provider': 'http_impl', 'effective_protocol': 'http_impl', 'local_asset_public_url': 'http_impl', 'selected_model': 'http_impl', 'volcengine_ark_asset_call': 'http_impl', 'is_agnes_provider': 'http_impl', 'looks_like_image_base64': 'http_impl', 'probe_volcengine_task_endpoint': 'inspection_impl', 'upload_local_video_to_cloud': 'http_impl', 'upstream_model_headers': 'inspection_impl', 'api_headers': 'http_impl', 'humanize_video_task_failure': 'http_impl', 'submit_apimart_avatar_asset': 'http_impl', 'log_net_error': 'http_impl', 'valid_video_image_input': 'http_impl', 'upload_video_to_temp_sh': 'http_impl', 'agnes_video_dimensions': 'http_impl', 'is_transient_tls_error': 'http_impl', 'is_yuli_provider': 'http_impl', 'upload_video_for_apimart': 'http_impl', 'agnes_video_image_url': 'http_impl', 'snap_size_to_multiple': 'http_impl', 'save_ai_image_to_output': 'http_impl', 'save_remote_video_to_output': 'http_impl', 'openai_video_proxy_public_reference_url': 'http_impl', 'fetch_models_from_upstream': 'inspection_impl', 'parse_error_payload_text': 'http_impl', 'provider_protocol': 'http_impl', 'is_volcengine_provider': 'http_impl', '_responses_wrap': 'http_impl', 'chat_prompt_size_override': 'http_impl', 'is_apimart_provider': 'http_impl', 'volcengine_video_prompt_text': 'http_impl', 'image_task_data': 'http_impl', 'text_from_chat_response': 'http_impl', 'is_lingjing_provider': 'http_impl', '_collect_video_url': 'http_impl', '_yuli_model_norm': 'http_impl', 'apimart_veo31_model': 'http_impl', 'fetch_image_task_payload': 'http_impl', 'responses_output_text_image': 'http_impl', 'gemini_openai_chat_base_url': 'http_impl', 'apimart_video_duration': 'http_impl', 'generate_volcengine_provider_image': 'http_impl', 'text_delta_from_chat_chunk': 'http_impl', 'apimart_upload_post': 'http_impl', 'agnes_video_frame_count': 'http_impl', 'provider_supports_avatar': 'http_impl', 'yuli_openai_model_name': 'http_impl', 'is_gpt_image_2_model': 'http_impl', 'post_openai_responses_stream': 'http_impl', 'extract_image_flexible': 'http_impl', 'image_task_fail_reason': 'http_impl', 'looks_like_html_response': 'http_impl', 'generate_lingjing_openai_video': 'http_impl', 'apimart_veo31_resolution': 'http_impl', 'extract_task_id': 'http_impl', 'effective_image_request_mode': 'http_impl', 'apimart_video_size': 'http_impl', 'generate_agnes_video': 'http_impl', '_volc_hmac': 'http_impl', 'extract_task_id_from_text': 'http_impl', 'responses_proxy_tool_size': 'http_impl', 'submit_volcengine_avatar_asset': 'http_impl', 'gemini_image_config': 'http_impl', 'is_gemini_provider': 'http_impl', 'upload_video_to_litterbox': 'http_impl', 'responses_image_size_instruction': 'http_impl', 'unwrap_apimart_response': 'http_impl', 'wait_for_agnes_video_task': 'http_impl', 'upload_audio_for_apimart': 'http_impl', 'avatar_platform_for_provider': 'http_impl', 'apply_agnes_model_defaults': 'inspection_impl', 'is_volcengine_seedream_model': 'http_impl', 'normalize_model_name_map': 'http_impl', 'volcengine_image_payload': 'http_impl', 'openai_video_proxy_local_image_path': 'http_impl', 'openai_compat_root_for_probe': 'inspection_impl', 'yuli_is_veo_openai_model': 'http_impl', 'local_media_path_for_cloud_upload': 'http_impl', 'apimart_video_reference_error': 'http_impl', 'upload_media_for_apimart': 'http_impl', 'local_video_path_for_cloud_upload': 'http_impl', 'friendly_chat_error_detail': 'http_impl', 'protocol_from_payload': 'inspection_impl', 'image_payload_from_string': 'http_impl', 'yuli_fetch_reference_bytes': 'http_impl', 'lingjing_openai_video_model': 'http_impl', 'image_output_meta': 'http_impl', 'gemini_endpoint_url': 'http_impl', 'generate_http_provider_image': 'http_impl', 'probe_openai_models_endpoint': 'inspection_impl', 'extract_images': 'http_impl', 'apimart_upload_payload_from_bytes': 'http_impl', 'apimart_upload_raw_file_payload': 'http_impl', 'normalize_gpt_image_2_size': 'http_impl', 'extract_image': 'http_impl', 'looks_like_generated_image_url': 'http_impl', 'public_base_url': 'http_impl', 'video_output_urls': 'http_impl', 'wait_for_image_task': 'http_impl', 'generate_yuli_openai_video': 'http_impl', 'apimart_veo31_duration': 'http_impl', 'extract_apimart_asset_url': 'http_impl', 'volcengine_public_asset_url': 'http_impl', 'normalize_apimart_video_reference': 'http_impl', 'upload_image_for_apimart': 'http_impl', 'upstream_models_url': 'inspection_impl', 'image_task_status': 'http_impl', 'apimart_size_resolution': 'http_impl', 'public_media_url_suffix': 'http_impl', 'sse_event': 'http_impl', 'apimart_avatar_asset_type': 'http_impl', 'apply_trusted_asset_prompt_index': 'http_impl', 'friendly_image_error_detail': 'http_impl', 'yuli_openai_size': 'http_impl', 'generate_gemini_provider_image': 'http_impl', 'run_jimeng_cli': 'http_impl', 'run_gemini_cli': 'http_impl', 'parse_gpt_image_2_skill_output': 'http_impl', 'is_antigravity_cli': 'http_impl', 'run_codex_cli': 'http_impl', 'generate_http_provider_video': 'http_impl', 'probe_async_endpoint': 'inspection_impl', 'fetch_upstream_models_from_payload': 'inspection_impl', 'fetch_upstream_models': 'inspection_impl', 'test_http_provider_connection': 'inspection_impl'}


_APPLICATION_OWNED_PROVIDER_FUNCTIONS = {
    "generate",
    "generate_angle_cloud",
    "generate_cloud",
    "jimeng_query_media",
    "ms_generate",
    "poll_angle_cloud",
    "run_workflow",
    "save_to_history",
}
MOVED_PROVIDER_FUNCTIONS = tuple(
    name
    for name in MOVED_PROVIDER_FUNCTIONS
    if name not in _APPLICATION_OWNED_PROVIDER_FUNCTIONS
)
for _application_name in _APPLICATION_OWNED_PROVIDER_FUNCTIONS:
    _CATEGORY_EXPORTS.pop(_application_name, None)

# Shared output-directory time-window scanning was removed from the Gemini CLI
# adapter because it could claim another generation run's files.
MOVED_PROVIDER_FUNCTIONS = tuple(
    name for name in MOVED_PROVIDER_FUNCTIONS
    if name != "codex_output_image_files"
)
_CATEGORY_EXPORTS.pop("codex_output_image_files", None)


_CATEGORY_EXPORTS["execute_http_text"] = "http_impl"
_CATEGORY_EXPORTS["recover_jimeng_media"] = "cli_impl"
_CATEGORY_EXPORTS["jimeng_image_prompt_validation_error"] = "cli_impl"
_CATEGORY_EXPORTS["jimeng_models_payload"] = "cli_impl"
_CATEGORY_EXPORTS["execute_http_text_stream"] = "http_impl"
_CATEGORY_EXPORTS["recover_http_image_task"] = "http_impl"
_CATEGORY_EXPORTS["save_remote_asset_to_output"] = "http_impl"
_CATEGORY_EXPORTS["is_private_asset_url"] = "http_impl"
_CATEGORY_EXPORTS["volcengine_media_reference_url"] = "http_impl"
_CATEGORY_EXPORTS["looks_like_image_media_url"] = "http_impl"
_CATEGORY_EXPORTS["volcengine_content_role"] = "http_impl"
_CATEGORY_EXPORTS["volcengine_video_duration"] = "http_impl"
_CATEGORY_EXPORTS["volcengine_video_resolution"] = "http_impl"
_CATEGORY_EXPORTS["is_volcengine_seedance2_model"] = "http_impl"
_CATEGORY_EXPORTS["probe_local_audio_duration_seconds"] = "http_impl"
_CATEGORY_EXPORTS["volcengine_video_reference_content_items"] = "http_impl"
_CATEGORY_EXPORTS["video_reference_to_frame_data_urls"] = "http_impl"


def _category_proxy(name):
    def call(*args, **kwargs):
        import importlib

        module = importlib.import_module(
            f".{_CATEGORY_EXPORTS[name]}", __package__
        )
        return getattr(module, name)(*args, **kwargs)

    call.__name__ = name
    return call


for _exported_name in _CATEGORY_EXPORTS:
    globals()[_exported_name] = _category_proxy(_exported_name)
