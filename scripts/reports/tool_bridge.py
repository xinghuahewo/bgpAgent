#!/usr/bin/env python3
"""报告工具的私有目录桥接：复用研究脚本，限制其文件与子进程访问。"""
from __future__ import annotations

# 中文伪代码：只接收宿主固定的脚本和目录；将相对路径变为当前任务路径；
# 拦截脚本内部的附件读写，禁止越界、网络、任意命令和输入改写。
import argparse
import importlib.util
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import sysconfig
import zoneinfo

SCRIPTS = {
    **{key: f"scripts/research/bgp_report_{key}.py" for key in ("workflow", "assembly", "charts", "series")},
    "summarize": "skills/bgp-event-report/scripts/summarize_timeseries.py",
    "plot": "skills/bgp-event-report/scripts/plot_timeline.py",
}
READ_FLAGS = {"--bundle", "--analysis", "--plan", "--draft", "--supplement", "--charts", "--config", "--contract", "--receipt", "--input", "--csv"}
WRITE_FLAGS = {"--out", "--output", "--output-prefix"}


def inside(path, root):
    return path == root or root in path.parents


def guarded_path(value, spec, write=False):
    base = Path(spec["jobDir"]).resolve()
    path = Path(value)
    path = (base / path).resolve() if not path.is_absolute() else path.resolve()
    roots = [base / "work"] if write else [base / "input", base / "work"]
    if not any(inside(path, root) for root in roots):
        raise ValueError("工具路径超出本次 input/work")
    if write and inside(path, base / "work/.tool-results"):
        raise ValueError('原始工具返回目录只由服务程序写入，作者可读')
    return path


def normalize_args(script, values, spec):
    if not isinstance(values, list) or any(not isinstance(value, str) or "\x00" in value for value in values):
        raise ValueError("工具参数必须是字符串数组")
    if script == "workflow" and (not values or values[0] not in {"analyze", "window", "compare-windows", "path-compare", "--help"}):
        raise ValueError('只允许分析本次指定的数据包')
    if script == "assembly" and (not values or values[0] not in {"merge", "author-init", "fact", "validate", "render", "--help"}):
        raise ValueError("作者不得使用演示正文")
    for value in values:
        if value.startswith("--") and "=" in value:
            raise ValueError("工具参数不接受等号形式")
    result = list(values)
    for index, value in enumerate(values):
        previous = values[index - 1] if index else None
        if previous in READ_FLAGS | WRITE_FLAGS:
            result[index] = str(guarded_path(value, spec, previous in WRITE_FLAGS))
        elif previous == "--plot-python":
            if Path(value).resolve() != Path(spec["pythonPath"]).resolve():
                raise ValueError('不得替换预设 Python')
        elif previous == "--font":
            if Path(value).resolve() != Path(spec["fontPath"]).resolve():
                raise ValueError('不得替换预设字体')
        elif script in {"summarize", "plot"} and index == 0 and not value.startswith("--"):
            result[index] = str(guarded_path(value, spec))
        elif value.startswith("/"):
            raise ValueError('非路径参数不能指定本机绝对路径')
    if script in {"charts", "plot"} or (script == "series" and "deliver-windows" in values):
        if "--font" not in values:
            result.extend(["--font", spec["fontPath"]])
    if script == "series" and "deliver-windows" in values and "--plot-python" not in values:
        result.extend(["--plot-python", spec["pythonPath"]])
    return result


def install_guard(spec, script, normalized):
    job = Path(spec["jobDir"]).resolve()
    repo = Path(spec["repoRoot"]).resolve()
    write_root = job / "work"
    reads = [job / "input", write_root]
    libraries = {Path(value).resolve() for key, value in sysconfig.get_paths().items()
                 if key in {"stdlib", "platstdlib", "purelib", "platlib"}}
    libraries.update(Path(value).resolve() for value in zoneinfo.TZPATH)
    # 常规运行时只允许读取代码、包内资源和唯一配置字体，凭据从未进入子进程。
    exact = {Path(__file__).resolve(), Path(spec["fontPath"]).resolve(), Path(os.devnull).resolve()}
    exact.update((repo / value).resolve() for value in SCRIPTS.values())
    exact.add((repo / "scripts/research/bgp_country_algorithms.py").resolve())
    original_run = subprocess.run

    def safe_run(argv, *args, **kwargs):
        if args or not isinstance(argv, list) or kwargs.get("shell") or len(argv) < 2:
            raise PermissionError("禁止未登记子进程")
        if Path(argv[0]).resolve() != Path(spec["pythonPath"]).resolve():
            raise PermissionError("禁止未登记解释器")
        rest = list(argv[1:])
        if rest and rest[0] == "-B":
            rest.pop(0)
        if not rest:
            raise PermissionError("子进程缺少脚本")
        selected = next((key for key, value in SCRIPTS.items() if (repo / value).resolve() == Path(rest[0]).resolve()), None)
        if selected not in {"plot", "series"}:
            raise PermissionError("禁止未登记子脚本")
        child = [spec["pythonPath"], "-I", "-B", str(Path(__file__).resolve()),
                 "--spec", json.dumps(spec, ensure_ascii=False), "--script", selected,
                 "--arguments", json.dumps(rest[1:], ensure_ascii=False)]
        return original_run(child, **kwargs)

    subprocess.run = safe_run

    def audit(event, values):
        if event == "open":
            candidate, mode, flags = values
            if isinstance(candidate, int):
                return
            path = Path(candidate).resolve()
            writing = bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))
            if writing:
                if not inside(path, write_root) or inside(path, write_root / ".tool-results"):
                    raise PermissionError("工具仅可写入 work")
            elif path not in exact and not any(inside(path, root) for root in reads + list(libraries)):
                raise PermissionError("工具内部附件路径超出本次允许目录: " + str(path))
        elif event in {"os.remove", "os.rmdir", "os.mkdir", "os.chmod", "os.utime"}:
            if not inside(Path(values[0]).resolve(), write_root) or inside(Path(values[0]).resolve(), write_root / ".tool-results"):
                raise PermissionError("工具不得更改 input 或其他目录")
        elif event in {"os.rename", "os.link", "os.symlink"}:
            if any(not inside(Path(value).resolve(), write_root) or inside(Path(value).resolve(), write_root / ".tool-results") for value in values[:2]):
                raise PermissionError("工具不得越界移动或链接")
        elif event.startswith("socket.") or event in {"os.system", "os.exec", "os.posix_spawn", "pty.spawn"}:
            raise PermissionError("报告工具不允许联网或任意命令")
        elif event == "subprocess.Popen":
            argv = values[1]
            if not isinstance(argv, list) or argv[:4] != [spec["pythonPath"], "-I", "-B", str(Path(__file__).resolve())]:
                raise PermissionError("报告工具只允许隔离绘图子进程")
    sys.addaudithook(audit)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--spec", required=True)
    parser.add_argument("--script", required=True, choices=SCRIPTS)
    parser.add_argument("--arguments", required=True)
    args = parser.parse_args()
    spec = json.loads(args.spec)
    normalized = normalize_args(args.script, json.loads(args.arguments), spec)
    entry = Path(spec["repoRoot"]) / SCRIPTS[args.script]
    sys.path.insert(0, str(entry.parent))
    os.chdir(spec["jobDir"])
    sys.argv = [str(entry)] + normalized
    install_guard(spec, args.script, normalized)
    runpy.run_path(str(entry), run_name="__main__")


if __name__ == "__main__":
    main()
