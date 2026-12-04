"""报告隔离测试共用的中文字体选择，适用于 macOS 与 Linux CI。"""
import os
from pathlib import Path


TEST_FONT = next(
    (Path(path) for path in (
        os.environ.get("DOMEYE_REPORT_TEST_FONT", ""),
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    ) if path and Path(path).is_file()),
    Path("__missing_report_test_font__"),
)
