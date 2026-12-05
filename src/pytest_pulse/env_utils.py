"""Collect machine/environment metadata — mirrors the JS _getEnvDetails() method."""
from __future__ import annotations
import os
import platform
import socket
import sys
from .types import CpuInfo, EnvDetails
from .shared_ui import console, error_console


def get_env_details() -> EnvDetails:
    try:
        host = socket.gethostname()
    except Exception:
        host = "unknown"

    os_name = f"{platform.system().lower()} {platform.release()}"

    try:
        import multiprocessing
        cpu_count = multiprocessing.cpu_count()
    except Exception:
        cpu_count = 1

    cpu_model = platform.processor() or platform.machine() or "Unknown"

    try:
        import psutil
        total_bytes = psutil.virtual_memory().total
        memory_str = f"{total_bytes / (1024 ** 3):.2f}GB"
    except ImportError:
        memory_str = "N/A"

    node_version = f"python {sys.version.split()[0]}"
    cwd = os.getcwd()

    return EnvDetails(
        host=host,
        os=os_name,
        cpu=CpuInfo(model=cpu_model, cores=cpu_count),
        memory=memory_str,
        node=node_version,
        cwd=cwd,
    )


def validate_output_dir(raw_dir: str | None) -> str | None:
    """Validate and canonicalize an operator/config-supplied output directory
    before it reaches any file operation. Rejects control characters and
    path traversal outside the current working directory."""
    if raw_dir is None:
        return None
    if any(ord(ch) < 32 for ch in raw_dir):
        raise ValueError("Invalid output directory: control characters are not allowed.")
    base_dir = os.path.realpath(os.getcwd())
    resolved_dir = os.path.realpath(os.path.join(base_dir, raw_dir))
    if os.path.commonpath([base_dir, resolved_dir]) != base_dir:
        raise ValueError(
            "Invalid output directory: path traversal outside working directory is not allowed."
        )
    return resolved_dir


def get_reporter_config(custom_dir: str | None = None) -> dict[str, str]:
    """Read output settings from config files (pytest.ini, pyproject.toml, etc.)."""
    output_dir = validate_output_dir(custom_dir) or "pulse-report"
    output_file = "playwright-pulse-report.json"
    
    import re
    for ini in ("pytest.ini", "setup.cfg", "pyproject.toml"):
        if os.path.isfile(ini):
            try:
                with open(ini, "r", encoding="utf-8") as f:
                    content = f.read()
                m = re.search(r"pulse[_-]output[_-]dir\s*=\s*(.+)", content)
                if m and not custom_dir:
                    output_dir = validate_output_dir(
                        m.group(1).strip().strip('"').strip("'")
                    ) or "pulse-report"
                m2 = re.search(r"pulse[_-]output[_-]file\s*=\s*(.+)", content)
                if m2:
                    candidate_file = os.path.basename(m2.group(1).strip().strip('"').strip("'"))
                    if candidate_file and candidate_file not in (".", ".."):
                        output_file = candidate_file
            except Exception:
                pass
    return {"outputDir": output_dir, "outputFile": output_file}
