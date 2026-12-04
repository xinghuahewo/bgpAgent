#!/usr/bin/env python3
"""用合成小表验证图形的时间、缺测、标注来源和真实导出，不读取业务数据。"""
from __future__ import annotations

import importlib.util
import json
import struct
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

import bgp_report_charts as charts


BASE = charts.ts("2037-11-21T00:00:00Z")
FONT = Path("/System/Library/Fonts/Supplemental/Arial Unicode.ttf")


def row(index, offset, value, segment="a", entity="country"):
    # 刻意保留零值、缺值、断段和不同年份，避免伊朗案例常量进入实现。
    return {"row_id": f"row_{entity}_{index}", "entity": entity, "segment": segment,
            "at": charts.iso(BASE + offset), "activity_start": charts.iso(BASE + offset - 300),
            "activity_end": charts.iso(BASE + offset), "resource": value,
            "announce": value, "withdraw": value}


def fixture(root, short=False):
    bundle = root / "bundle"
    bundle.mkdir()
    country = [row(0, 300, 100), row(1, 600, 99), row(2, 900, 0), row(3, 1200, None),
               row(4, 1500, 97), row(5, 1800, 99, "b"), row(6, 2400, 100, "b"), row(7, 90000, 99, "c")]
    if short:
        country = country[:-1]
    network = [dict(r, row_id="asn_" + r["row_id"], entity="64499") for r in country]
    metadata = [{"row_id": "meta_1", "asn": "64499", "as_name": "测试网络", "historical_identity_applicability": "Unknown"}]
    manifest = {"schema_version": 1, "scope": {"collector": "fixture", "country": "ZZ", "event_date": "2037-11-21",
                 "start": charts.iso(BASE), "end": charts.iso(BASE + (2400 if short else 90300))},
                "parameters": {"cadence_seconds": 300, "event_window_days": 1}, "tables": {},
                "adapter_metadata": {"resource_unit": "ipv4_24_covered_block", "activity_unit": "accepted_route_element"}}
    for name, data in (("country", country), ("asn", network), ("metadata", metadata)):
        raw = json.dumps(data, ensure_ascii=False).encode()
        (bundle / (name + ".json")).write_bytes(raw)
        manifest["tables"][name] = {"file": name + ".json", "sha256": charts.sha(raw), "rows": len(data)}
    raw = json.dumps(manifest, ensure_ascii=False).encode()
    (bundle / "manifest.json").write_bytes(raw)
    analysis = {"schema_version": 1, "input": {"scope": manifest["scope"], "hashes": {"manifest": charts.sha(raw)}},
                "questions": [{"id": q} for q in ("q_resource", "q_objects", "q_network")], "source_refs": {"ref_1": {}},
                "facts": [{"id": "fact_prefix", "kind": "prefix_transitions", "question": "q_objects", "metric": "paired_majority_state", "unit": "exact_prefix",
                           "time_window": {"start": charts.iso(BASE + 600), "end": charts.iso(BASE + (1800 if short else 86400))},
                           "population": {"baseline_at": charts.iso(BASE + 300)}, "source_refs": ["ref_1"], "limitations": [],
                           "values": {"R_to_R": 10, "L_to_R": 2, "R_to_L": 0, "L_to_L": 1, "unknown_any_prefixes": 4,
                                      "baseline_prefixes": 17, "paired_known_prefixes": 13, "unknown_transition_counts": {"U_U": 4},
                                      "majority_threshold": 3, "fixed_endpoint_count": 5}}]}
    path = root / "analysis.json"
    path.write_text(json.dumps(analysis, ensure_ascii=False))
    return bundle, path, country


class GeometryTests(unittest.TestCase):
    def test_only_adjacent_same_segment_known_points_are_joined(self):
        rows = [row(0, 300, 5), row(1, 600, 0), row(2, 1200, 4), row(3, 1500, 3, "b"),
                row(4, 1800, None, "b"), row(5, 2100, 2, "b"), row(6, 2400, 2, "b")]
        runs, audit = charts.series_runs(list(reversed(rows)), "resource", 300, BASE, BASE + 3000)
        self.assertEqual([[p["value"] for p in run] for run in runs], [[5, 0], [4], [3], [2, 2]])
        self.assertEqual((audit["points"], audit["singleton_points"], audit["unknown_values"]), (6, 2, 1))
        for run in runs:
            for left, right in zip(run, run[1:]):
                self.assertEqual(left["segment"], right["segment"])
                self.assertEqual(charts.ts(right["at"]) - charts.ts(left["at"]), 300)

    def test_activity_is_at_midpoint_and_disjoint_intervals_do_not_join(self):
        rows = [row(0, 300, 2), row(1, 600, 3)]
        runs, _ = charts.series_runs(rows, "announce", 300, BASE, BASE + 600)
        self.assertEqual([p["x_time"] for p in runs[0]], [BASE + 150, BASE + 450])
        rows[1]["activity_start"] = charts.iso(BASE + 330)
        runs, audit = charts.series_runs(rows, "withdraw", 300, BASE, BASE + 600)
        self.assertEqual(audit["runs"], 2)
        self.assertEqual(runs[1][0]["x_time"], BASE + 465)

    def test_annotation_values_and_times_follow_the_selected_row(self):
        rows = [row(0, 300, 20), row(1, 600, 18)]
        runs, _ = charts.series_runs(rows, "resource", 300, BASE, BASE + 900)
        annotation = charts.select_annotations(runs, [{"row_id": rows[1]["row_id"]}])[0]
        self.assertEqual((annotation["at"], annotation["value"]), (rows[1]["at"], 18))
        rows[1]["resource"] = 17
        rows[1]["at"] = charts.iso(BASE + 660)
        runs, _ = charts.series_runs(rows, "resource", 300, BASE, BASE + 900)
        annotation = charts.select_annotations(runs, [{"row_id": rows[1]["row_id"]}])[0]
        self.assertEqual((annotation["at"], annotation["value"]), (rows[1]["at"], 17))
        with self.assertRaises(ValueError):
            charts.select_annotations(runs, [{"row_id": rows[1]["row_id"], "value": 18}])
        with self.assertRaises(ValueError):
            charts.select_annotations(runs, [{"at": charts.iso(BASE + 600)}])

    def test_unknown_and_out_of_window_rows_cannot_be_annotated(self):
        rows = [row(0, 300, None), row(1, 600, 0), row(2, 900, 2)]
        runs, _ = charts.series_runs(rows, "resource", 300, BASE, BASE + 600)
        self.assertEqual(charts.select_annotations(runs)[0]["value"], 0)
        for item in (rows[0], rows[2]):
            with self.assertRaises(ValueError):
                charts.select_annotations(runs, [{"row_id": item["row_id"]}])

    def test_duplicate_time_and_negative_counts_are_rejected(self):
        for rows in ([row(0, 300, 1), row(1, 300, 2)], [row(0, 300, -1)]):
            with self.assertRaises(ValueError):
                charts.series_runs(rows, "resource", 300, BASE, BASE + 600)

    def test_ticks_are_real_instants_and_count_axes_remain_nonnegative(self):
        ticks = charts.time_ticks(BASE + 2700, BASE + 17100)
        self.assertGreaterEqual(len(ticks), 2)
        for tick in ticks:
            self.assertEqual(charts.ts(tick["at"]), tick["time"])
            self.assertIn("11-21", tick["label"])
            self.assertTrue(BASE + 2700 <= tick["time"] <= BASE + 17100)
        for values in ([0], [1, 2], [100, 100], []):
            for zero in (True, False):
                low, high, steps = charts.numeric_axis(values, zero)
                self.assertGreaterEqual(low, 0)
                self.assertGreater(high, low)
                self.assertTrue(all(v >= 0 for v in steps))

    def test_window_defaults_follow_changed_event_dates_and_sampling_rows(self):
        manifest = {"scope": {"start": charts.iso(BASE + 43200), "end": charts.iso(BASE + 3 * 86400), "event_date": "2037-11-21"},
                    "parameters": {"event_window_days": 1, "cadence_seconds": 300}}
        rows = [row(0, 43200, 99), row(1, 45000, 80), row(2, 90000, 0)]
        windows = charts.resolve_windows(manifest, rows, {})
        self.assertEqual(windows["main_window"]["end"], charts.iso(BASE + 45000 + 7200))
        self.assertEqual(windows["followup_window"]["start"], charts.iso(BASE + 86400))
        with self.assertRaises(ValueError):
            charts.resolve_windows(manifest, rows, {"main_window": {"start": charts.iso(BASE), "end": charts.iso(BASE + 45000), "reason": "越界"}})

    def test_main_window_accepts_strict_subwindows_including_a_shared_endpoint(self):
        # 严格子窗可以与全期共享一个端点，不能为了形式上的放大任意丢弃另一端数据。
        manifest = {"scope": {"start": charts.iso(BASE), "end": charts.iso(BASE + 7200), "event_date": "2037-11-21"},
                    "parameters": {"event_window_days": 1, "cadence_seconds": 300}}
        for left, right in ((0, 3600), (300, 7200), (300, 6900)):
            with self.subTest(left=left, right=right):
                selected = {"start": charts.iso(BASE + left), "end": charts.iso(BASE + right), "reason": "合成阶段比较"}
                actual = charts.resolve_windows(manifest, [], {"main_window": selected})["main_window"]
                self.assertEqual(actual["role"], "local_zoom")
                self.assertEqual((actual["start"], actual["end"]), (selected["start"], selected["end"]))

    def test_followup_role_tracks_declared_event_end_on_changed_dates(self):
        # 更换日期与事件窗天数，验证约束依赖声明边界，而不是某个事件的常量。
        for date, days in (("2037-11-21", 1), ("2042-07-09", 3)):
            with self.subTest(date=date, days=days):
                start = charts.ts(date + "T00:00:00Z")
                event_end = start + days * 86400
                manifest = {"scope": {"start": charts.iso(start), "end": charts.iso(event_end + 86400), "event_date": date},
                            "parameters": {"cadence_seconds": 300, "event_window_days": days}}
                selected = {"start": charts.iso(start + 300), "end": charts.iso(event_end + 300), "reason": "比较跨事件窗的网络观测"}
                with self.assertRaisesRegex(ValueError, "network_window"):
                    charts.resolve_windows(manifest, [], {"followup_window": selected})
                arbitrary = charts.resolve_windows(manifest, [], {"network_window": selected})
                self.assertEqual(arbitrary["network_window"]["role"], "selected_period")
                self.assertEqual(arbitrary["network_window"]["start"], selected["start"])
                self.assertNotIn("followup_window", arbitrary)
                boundary = dict(selected, start=charts.iso(event_end))
                followup = charts.resolve_windows(manifest, [], {"followup_window": boundary})
                self.assertEqual(followup["network_window"]["role"], "followup")
                self.assertEqual(followup["declared_event_window"]["end"], charts.iso(event_end))
                with self.assertRaises(ValueError):
                    charts.resolve_windows(manifest, [], {"network_window": selected, "followup_window": boundary})

    def test_no_declared_followup_is_explicitly_an_observation_period(self):
        manifest = {"scope": {"start": charts.iso(BASE), "end": charts.iso(BASE + 7200), "event_date": "2037-11-21"},
                    "parameters": {"cadence_seconds": 300, "event_window_days": 2}}
        windows = charts.resolve_windows(manifest, [], {})
        self.assertEqual(windows["network_window"]["role"], "observation_period")
        self.assertNotIn("followup_window", windows)
        self.assertEqual(windows["declared_event_window"]["end"], charts.iso(BASE + 2 * 86400))
        self.assertEqual(windows["network_window"]["end"], manifest["scope"]["end"])
        del manifest["parameters"]["event_window_days"]
        self.assertIsNone(charts.resolve_windows(manifest, [], {})["declared_event_window"])
        with self.assertRaisesRegex(ValueError, "network_window"):
            charts.resolve_windows(manifest, [], {"followup_window": {"start": charts.iso(BASE), "end": charts.iso(BASE + 3600), "reason": "缺少声明边界"}})


@unittest.skipUnless(FONT.exists() and importlib.util.find_spec("reportlab") and importlib.util.find_spec("pypdfium2"), "图形测试需要指定文档运行时和中文字体")
class ExportTests(unittest.TestCase):
    def test_fixture_exports_real_dual_format_graphics_and_bound_receipt(self):
        from bgp_report_assembly import load_analysis, load_charts
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle, analysis_path, country = fixture(root)
            config = {"main_window": {"start": charts.iso(BASE + 300), "end": charts.iso(BASE + 2400), "reason": "检查事件局部样本"},
                      "network_window": {"start": charts.iso(BASE), "end": charts.iso(BASE + 90300), "reason": "检查稀疏样本"},
                      "network_asns": [64499], "annotations": {"timeline_zoom": {"resource": [{"row_id": country[2]["row_id"]}]}}}
            out = root / "charts"
            result = charts.generate(bundle, analysis_path, out, FONT, config)
            self.assertEqual({c["id"] for c in result["charts"]}, {"timeline", "transitions", "timeline_zoom", "network_followup"})
            analysis, digest = load_analysis(analysis_path)
            self.assertEqual(len(load_charts(out / "charts.json", analysis, digest)), 4)
            for chart in result["charts"]:
                svg, png = (out / chart["file"]).read_bytes(), (out / chart["png"]).read_bytes()
                self.assertEqual(charts.sha(svg), chart["sha256"])
                self.assertEqual(charts.sha(png), chart["png_sha256"])
                self.assertEqual(png[:8], b"\x89PNG\r\n\x1a\n")
                self.assertEqual(struct.unpack(">II", png[16:24]), (int(chart["width"] * 1.25), int(chart["height"] * 1.25)))
                tree = ET.fromstring(svg)
                shapes = [e for e in tree.iter() if e.tag.rsplit("}", 1)[-1] in {"path", "polyline", "line", "rect", "circle"}]
                self.assertGreater(len(shapes), 5)
                if chart["id"] != "transitions":
                    self.assertTrue(any(e.tag.endswith("polyline") for e in shapes))
            contract = json.loads((out / "chart_contract.json").read_text())
            figures = {f["id"]: f for f in contract["figures"]}
            zoom_chart = next(c for c in result["charts"] if c["id"] == "timeline_zoom")
            self.assertEqual(zoom_chart["role"], "local_zoom")
            self.assertEqual(zoom_chart["window"], figures["timeline_zoom"]["window"])
            self.assertIn("局部放大", zoom_chart["title"])
            network_chart = next(c for c in result["charts"] if c["id"] == "network_followup")
            self.assertEqual(network_chart["role"], "selected_period")
            self.assertEqual(network_chart["window"], figures["network_followup"]["window"])
            self.assertNotIn("后续", network_chart["title"] + network_chart["caption"] + network_chart["png"])
            for value in (config["network_window"]["start"], config["network_window"]["end"]):
                self.assertIn(charts.human_time(value), network_chart["caption"])
            self.assertEqual(figures["transitions"]["counts"], [10, 2, 0, 1, 4])
            self.assertEqual(len(figures["transitions"]["labels"]), 5)
            self.assertEqual(figures["transitions"]["before"], charts.iso(BASE + 600))
            self.assertEqual(figures["transitions"]["after"], charts.iso(BASE + 86400))
            panel = figures["timeline_zoom"]["panels"][0]
            self.assertEqual(panel["annotations"][0]["value"], 0)
            x, _, width, _ = panel["box"]
            start, end = charts.ts(panel["window"]["start"]), charts.ts(panel["window"]["end"])
            for tick in panel["ticks"]:
                self.assertAlmostEqual((tick["x"] - x) / width, (tick["time"] - start) / (end - start))
            receipt = json.loads((out / "generation_receipt.json").read_text())
            self.assertEqual(receipt["config"], config)
            self.assertEqual(receipt["entrypoint_sha256"], charts.sha(Path(charts.__file__).read_bytes()))
            self.assertTrue(receipt["same_drawing_for_svg_and_png"])
            with self.assertRaises(ValueError):
                charts.generate(bundle, analysis_path, out, FONT)

    def test_full_main_window_fails_before_renderer_and_output_creation(self):
        # 对相同实际时刻使用不同 ISO 写法，并检查新目录和已有空目录都没有产物。
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle, analysis_path, _ = fixture(root)
            for suffix, existing in (("Z", False), ("+00:00", True)):
                with self.subTest(suffix=suffix, existing=existing):
                    out = root / ("existing" if existing else "new")
                    if existing:
                        out.mkdir()
                    selected = {"start": charts.iso(BASE).replace("Z", suffix),
                                "end": charts.iso(BASE + 90300).replace("Z", suffix), "reason": "全期不能称局部"}
                    with patch.object(charts, "ReportCharts", side_effect=AssertionError("不应进入绘图")):
                        with self.assertRaisesRegex(ValueError, "main_window.*严格子窗"):
                            charts.generate(bundle, analysis_path, out, FONT, {"main_window": selected})
                    self.assertEqual(out.exists(), existing)
                    if existing:
                        self.assertEqual(list(out.iterdir()), [])

    def test_short_default_exports_full_overview_and_preserves_all_samples(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle, analysis_path, country = fixture(root, short=True)
            out = root / "short_charts"
            result = charts.generate(bundle, analysis_path, out, FONT)
            chart = next(c for c in result["charts"] if c["id"] == "timeline_zoom")
            contract = json.loads((out / "chart_contract.json").read_text())
            figure = next(f for f in contract["figures"] if f["id"] == chart["id"])
            self.assertEqual(chart["role"], "overview")
            self.assertEqual(chart["window"], contract["windows"]["main_window"])
            self.assertEqual(figure["window"], chart["window"])
            self.assertEqual((chart["window"]["start"], chart["window"]["end"]), (charts.iso(BASE), charts.iso(BASE + 2400)))
            self.assertIn("观察期总览", chart["title"] + chart["caption"])
            self.assertNotIn("局部放大", chart["title"] + chart["caption"] + chart["png"])
            svg_text = " ".join(ET.fromstring((out / chart["file"]).read_bytes()).itertext())
            self.assertIn(chart["title"], svg_text)
            for value in (chart["window"]["start"], chart["window"]["end"]):
                self.assertIn(charts.human_time(value), chart["caption"])
                self.assertIn(charts.human_time(value), svg_text)
            for panel in figure["panels"]:
                self.assertEqual({key for run in panel["runs"] for key in run}, {r["row_id"] for r in country if r[panel["metric"]] is not None})
                self.assertEqual((panel["audit"]["points"], panel["audit"]["unknown_values"], panel["audit"]["runs"]), (6, 1, 4))
            self.assertIn(0, [p["value"] for p in figure["panels"][0]["annotations"]])
            network = next(c for c in result["charts"] if c["id"] == "network_followup")
            self.assertEqual(network["role"], "observation_period")

    def test_mislabelled_followup_fails_before_renderer_and_output_creation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle, analysis_path, _ = fixture(root)
            out = root / "invalid_charts"
            config = {"followup_window": {"start": charts.iso(BASE + 300), "end": charts.iso(BASE + 3600), "reason": "事件期间不能误称后续"}}
            with patch.object(charts, "ReportCharts", side_effect=AssertionError("不应进入绘图")):
                with self.assertRaisesRegex(ValueError, "network_window"):
                    charts.generate(bundle, analysis_path, out, FONT, config)
            self.assertFalse(out.exists())

    def test_default_followup_exports_the_matching_role_range_and_samples(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle, analysis_path, _ = fixture(root)
            out = root / "default_charts"
            result = charts.generate(bundle, analysis_path, out, FONT)
            chart = next(c for c in result["charts"] if c["id"] == "network_followup")
            self.assertEqual(chart["role"], "followup")
            self.assertEqual(chart["window"]["start"], charts.iso(BASE + 86400))
            contract = json.loads((out / "chart_contract.json").read_text())
            figure = next(f for f in contract["figures"] if f["id"] == chart["id"])
            self.assertEqual(figure["window"], chart["window"])
            self.assertEqual(figure["panels"][0]["audit"]["points"], 1)
            for annotation in figure["panels"][0]["annotations"]:
                self.assertGreaterEqual(charts.ts(annotation["at"]), BASE + 86400)
            svg_text = " ".join(ET.fromstring((out / chart["file"]).read_bytes()).itertext())
            for value in (chart["window"]["start"], chart["window"]["end"]):
                self.assertIn(charts.human_time(value), chart["caption"])
                self.assertIn(charts.human_time(value), svg_text)
            self.assertIn(chart["title"], svg_text)
            self.assertEqual((out / chart["png"]).read_bytes()[:8], b"\x89PNG\r\n\x1a\n")

    def test_bound_table_drift_is_rejected_before_export(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle, analysis_path, _ = fixture(root)
            (bundle / "asn.json").write_text("[]")
            with self.assertRaises(ValueError):
                charts.generate(bundle, analysis_path, root / "charts", FONT)
            self.assertFalse((root / "charts").exists())


if __name__ == "__main__":
    unittest.main()
