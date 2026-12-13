"""向后兼容导出：请直接从 ``inalpha_research.untrusted_evidence`` 导入。"""
from __future__ import annotations

from ..untrusted_evidence import (
    UNTRUSTED_EVIDENCE_RULES,
    render_untrusted_evidence,
    render_web_results,
    wrap_untrusted_evidence,
)

__all__ = [
    "UNTRUSTED_EVIDENCE_RULES",
    "render_untrusted_evidence",
    "render_web_results",
    "wrap_untrusted_evidence",
]
