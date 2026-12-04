"""BGP 报告工作流的独立语义检查：仅使用临时合成数据，不读取真实制品。"""

from __future__ import annotations

import csv
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone


HERE = Path(__file__).resolve().parent


def load_module(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def write_csv(path: Path, rows: list[dict]):
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def stamp(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")


def add_fixture_tables(assembly, analysis, plan):
    # 表格回归显式选择可用表，避免测试再依赖作者初稿自动堆表。
    for choice in assembly.authoring_options(analysis)['optional_tables']:
        section = next(s for s in plan['sections'] if s['id'] == choice['question_id'])
        section['blocks'].append(dict(choice['block']))
    return plan


class SyntheticBundle:
    """与伊朗答案无关的两日、小时采样和三 AS 固定对象。"""

    def __init__(self, root: Path):
        self.root = root
        self.source = root / "source"
        self.source.mkdir()
        self.bundle = root / "bundle"
        start = datetime(2032, 5, 1, tzinfo=timezone.utc)
        self.country = []
        for index in range(48):
            at = start + timedelta(hours=index)
            value = 100 if index < 24 else ([80, 80, 90, 90, 90, 100] + [100] * 18)[index - 24]
            self.country.append({
                "segment": "synthetic-a",
                "utc_source_day": at.date().isoformat(),
                "source_id": f"fixture-source-{index:03d}",
                "activity_start_utc": stamp(at),
                "activity_end_exclusive_utc": stamp(at + timedelta(hours=1)),
                "resource_at_utc": stamp(at + timedelta(hours=1)),
                "ipv4_24_blocks": value,
                "announce": 10 if index < 24 else 100,
                "withdraw": 2 if index < 24 else 20,
                "irrelevant_answer_hint": "DO_NOT_COPY_FINISHED_ANSWER",
            })
        self.asn = [dict(row, asn=65001) for row in self.country]
        definitions = [
            (65001, "10.0.0.0/24", "R", "R", 0),
            (65001, "10.0.1.0/24", "L", "R", 1),
            (65001, "10.0.2.0/24", "R", "L", 0),
            (65001, "10.0.3.0/24", "L", "L", 0),
            (65001, "10.0.4.0/24", "U", "U", 0),
            (65002, "10.1.0.0/24", "L", "R", 0),
            (65002, "10.1.1.0/24", "R", "R", 0),
            (65003, "10.2.0.0/24", "U", "U", 0),
            (65004, "10.3.0.0/24", "L", "R", 1),
        ]
        status = {"R": "majority_visible", "L": "not_majority_visible", "U": "unknown_not_captured"}
        self.prefixes = [
            {"asn": asn, "prefix": prefix, "cohort": cohort,
             "followup_capture_includes_prefix": int(before != "U"),
             "s1_status": status[before], "s2_status": status[after]}
            for asn, prefix, before, after, cohort in definitions
        ]
        self.metadata = [
            {"asn": asn, "as_name": f"Fixture-{asn}", "org_name": f"Fixture org {asn}",
             "iran_static_reference": int(asn != 65004), "historical_identity_applicability": "Unknown",
             "old_summary_answer": "DO_NOT_COPY_FINISHED_ANSWER"}
            for asn in (65001, 65002, 65003, 65004)
        ]
        self.config = {
            "schema_version": 1,
            "adapter": "domeye_saved_tables_v1",
            "scope": {"collector": "rrc-fixture", "country": "IR",
                      "event_date": "2032-05-02", "start": stamp(start),
                      "end": stamp(start + timedelta(days=2))},
            "sources": {name: str(self.source / filename) for name, filename in [
                ("country_csv", "country.csv"), ("asn_csv", "asn.csv"),
                ("prefix_states_csv", "prefix.csv"), ("as_metadata_csv", "metadata.csv")]},
            "prefix_snapshots": {
                "baseline": "2032-05-01T00:00:00Z", "before": "2032-05-02T00:00:00Z",
                "after": "2032-05-03T00:00:00Z", "fixed_endpoint_count": 3,
                "majority_threshold": 2, "capture_scope": "合成选择性保存，非随机抽样"},
            "parameters": {"cadence_seconds": 3600, "event_window_days": 1,
                           "candidate_jump_fraction": 0.05,
                           "candidate_alternative_fractions": [0.02, 0.10],
                           "candidate_min_samples": 2, "max_candidates": 8},
        }

    def write(self) -> Path:
        for name, rows in [("country.csv", self.country), ("asn.csv", self.asn),
                           ("prefix.csv", self.prefixes), ("metadata.csv", self.metadata)]:
            write_csv(self.source / name, rows)
        (self.source / "finished_report.md").write_text("DO_NOT_COPY_FINISHED_REPORT", encoding="utf-8")
        path = self.root / "config.json"
        path.write_text(json.dumps(self.config, ensure_ascii=False), encoding="utf-8")
        return path


class WorkflowSemanticTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workflow = load_module("bgp_report_workflow")

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.fixture = SyntheticBundle(Path(self.temporary.name))

    def prepare(self):
        self.workflow.prepare(self.fixture.write(), self.fixture.bundle)
        return self.workflow.analyze(self.fixture.bundle)

    @staticmethod
    def one(analysis, kind, metric=None):
        found = [f for f in analysis["facts"] if f["kind"] == kind and
                 (metric is None or f["metric"] == metric)]
        if len(found) != 1:
            raise AssertionError((kind, metric, len(found)))
        return found[0]

    def test_activity_day_and_resource_closed_window_use_different_boundaries(self):
        analysis = self.prepare()
        ref = next(f for f in analysis["facts"] if f["kind"] == "activity_summary"
                   and f["metric"] == "announce" and f["population"]["role"] == "reference")
        self.assertEqual(ref["values"]["observed_rows"], 24)
        self.assertEqual(ref["values"]["maximum"], 10)
        self.assertEqual(ref["time_window"]["boundary"], "[start,end)")
        window = self.workflow.window(self.fixture.bundle, "country", "2032-05-02T00:00:00Z",
                                      "2032-05-02T02:00:00Z", reason="检查两端包含")
        values = self.one(window, "window_summary")["values"]
        self.assertEqual(values["observed_rows"], 3)
        self.assertEqual((values["minimum"], values["maximum"]), (80, 100))

    def test_missing_reference_slot_disables_ratios_and_candidates(self):
        self.fixture.country.pop(4)
        analysis = self.prepare()
        scope = self.one(analysis, "scope_audit")["values"]
        self.assertFalse(scope["reference_day_qualified"])
        self.assertEqual(scope["reference_audit"]["missing_slots"], 1)
        for fact in analysis["facts"]:
            if fact["kind"] == "activity_comparison":
                self.assertIsNone(fact["values"]["event_max_to_reference_max"])
        self.assertEqual(analysis["candidate_windows"], [])

    def test_zero_reference_is_not_an_infinite_or_zero_ratio(self):
        for row in self.fixture.country[:24]:
            row["announce"] = row["withdraw"] = row["ipv4_24_blocks"] = 0
        analysis = self.prepare()
        for fact in analysis["facts"]:
            if fact["kind"] == "activity_comparison":
                self.assertIsNone(fact["values"]["event_max_to_reference_max"])
                self.assertEqual(fact["values"]["ratio_status"], "zero_reference_maximum")
        self.assertEqual(analysis["candidate_windows"], [])

    def test_missing_numeric_is_unknown_and_not_zero(self):
        self.fixture.country[1]["ipv4_24_blocks"] = ""
        self.fixture.country[1]["announce"] = ""
        analysis = self.prepare()
        _, tables = self.workflow.load_bundle(self.fixture.bundle)
        self.assertIsNone(tables["country"][1]["resource"])
        self.assertIsNone(tables["country"][1]["announce"])
        ref = next(f for f in analysis["facts"] if f["kind"] == "resource_daily"
                   and f["time_window"]["start"] == "2032-05-01T00:00:00Z")
        self.assertEqual(ref["values"]["known_values"], 23)
        self.assertEqual(ref["values"]["missing_values"], 1)
        self.assertEqual(ref["values"]["minimum"], 100)
        self.assertEqual(analysis["candidate_windows"], [])

    def test_gap_and_segment_boundaries_do_not_create_adjacent_changes(self):
        self.fixture.country[26]["segment"] = "synthetic-b"
        self.fixture.country.pop(28)
        analysis = self.prepare()
        scope = self.one(analysis, "scope_audit")["values"]
        excluded = scope["excluded_adjacent_comparisons"]
        self.assertTrue(any("segment_change" in row["reasons"] for row in excluded))
        self.assertTrue(any("nonconsecutive_time" in row["reasons"] for row in excluded))
        selected = self.one(analysis, "resource_adjacent_changes")["values"]["selected"]
        excluded_pairs = {(r["before_row_id"], r["after_row_id"]) for r in excluded}
        self.assertFalse(any((r["before_row_id"], r["after_row_id"]) in excluded_pairs for r in selected))
        window = self.workflow.window(self.fixture.bundle, "country", "2032-05-02T00:00:00Z",
                                      "2032-05-02T08:00:00Z", reason="检查缺口和来源段")
        values = self.one(window, "window_summary")["values"]
        self.assertEqual(values["segment_count"], 2)
        self.assertFalse(values["consecutive_observed_grid"])
        self.assertEqual(values["max_observed_gap_seconds"], 7200)

    def test_internal_continuity_does_not_claim_complete_requested_edges(self):
        self.fixture.country.pop(23)
        self.prepare()
        window = self.workflow.window(self.fixture.bundle, "country", "2032-05-02T00:00:00Z",
                                      "2032-05-02T03:00:00Z", reason="故意缺请求起点")
        values = self.one(window, "window_summary")["values"]
        self.assertTrue(values["consecutive_observed_grid"])
        self.assertFalse(values["requested_coverage"]["complete_requested_window"])
        self.assertEqual(values["requested_coverage"]["missing_grid_points"], 1)
        self.assertFalse(values["requested_coverage"]["start_observed"])

    def test_candidate_window_follows_declared_rule_not_event_specific_times(self):
        analysis = self.prepare()
        main = [r for r in analysis["candidate_windows"] if r["primary_rule"]]
        self.assertEqual(len(main), 1)
        self.assertEqual((main[0]["start"], main[0]["end"]),
                         ("2032-05-02T03:00:00Z", "2032-05-02T05:00:00Z"))
        self.assertEqual(main[0]["parameters"]["jump_fraction_of_reference"], 0.05)

    def test_prefix_pairing_conserves_unknown_and_uses_country_not_cohort(self):
        analysis = self.prepare()
        values = self.one(analysis, "prefix_transitions")["values"]
        self.assertEqual(values["baseline_prefixes"], 8)
        self.assertEqual(values["baseline_AS_count"], 3)
        self.assertEqual([values[k] for k in ["R_to_R", "L_to_R", "R_to_L", "L_to_L"]], [2, 2, 1, 1])
        self.assertEqual(values["paired_known_prefixes"], 6)
        self.assertEqual(values["unknown_any_prefixes"], 2)
        self.assertEqual(values["unknown_transition_counts"], {"U_U": 2})
        self.assertEqual(values["fixed_endpoint_count"], 3)
        self.assertEqual(values["majority_threshold"], 2)
        _, tables = self.workflow.load_bundle(self.fixture.bundle)
        self.assertTrue(any(r["prefix"] == "10.0.2.0/24" for r in tables["prefix_states"]))
        self.assertFalse(any(r["asn"] == "65004" for r in tables["prefix_states"]))

    def test_captured_but_unknown_origin_remains_unpaired(self):
        row = self.fixture.prefixes[0]
        row["s2_status"] = "unknown_origin_parse"
        values = self.one(self.prepare(), "prefix_transitions")["values"]
        self.assertEqual(values["captured_prefixes"], 6)
        self.assertEqual(values["paired_known_prefixes"], 5)
        self.assertEqual(values["unknown_any_prefixes"], 3)
        self.assertEqual(values["unknown_transition_counts"]["R_U"], 1)

    def test_duplicate_prefix_and_inconsistent_capture_are_rejected(self):
        for duplicate in (True, False):
            with self.subTest(duplicate=duplicate), tempfile.TemporaryDirectory() as directory:
                fixture = SyntheticBundle(Path(directory))
                if duplicate:
                    fixture.prefixes.append(dict(fixture.prefixes[0]))
                else:
                    fixture.prefixes[0]["followup_capture_includes_prefix"] = 0
                with self.assertRaises(ValueError):
                    self.workflow.prepare(fixture.write(), fixture.bundle)

    def test_case_selection_is_deterministic_under_input_reordering(self):
        first = self.one(self.prepare(), "object_examples")["values"]["examples"]
        with tempfile.TemporaryDirectory() as directory:
            fixture = SyntheticBundle(Path(directory))
            fixture.prefixes.reverse()
            fixture.metadata.reverse()
            self.workflow.prepare(fixture.write(), fixture.bundle)
            second = self.one(self.workflow.analyze(fixture.bundle), "object_examples")["values"]["examples"]
        self.assertEqual(first, second)
        self.assertEqual({r["type"]: r["asn"] for r in first}, {
            "fully_captured_improvement": 65002,
            "partially_captured_improvement": 65001,
            "reverse_change": 65001,
        })

    def test_prepared_bundle_does_not_copy_derived_answers_or_siblings(self):
        self.prepare()
        text = "\n".join(p.read_text() for p in self.fixture.bundle.iterdir() if p.is_file())
        self.assertNotIn("DO_NOT_COPY_FINISHED_ANSWER", text)
        self.assertNotIn("DO_NOT_COPY_FINISHED_REPORT", text)
        _, tables = self.workflow.load_bundle(self.fixture.bundle)
        self.assertFalse(any("cohort" in row for row in tables["prefix_states"]))
        self.assertFalse(any("old_summary_answer" in row for row in tables["metadata"]))

    def test_tampered_bundle_table_hash_is_rejected(self):
        self.prepare()
        path = self.fixture.bundle / "country.json"
        rows = json.loads(path.read_text())
        rows[0]["resource"] = 999
        path.write_text(json.dumps(rows))
        with self.assertRaisesRegex(ValueError, "哈希漂移"):
            self.workflow.load_bundle(self.fixture.bundle)

    def test_existing_analysis_is_not_overwritten(self):
        analysis = self.prepare()
        out = self.fixture.root / "analysis"
        self.workflow.persist_result(out, "analysis.json", copy.deepcopy(analysis))
        before = {p.name: p.read_bytes() for p in out.iterdir()}
        with self.assertRaises(ValueError):
            self.workflow.persist_result(out, "analysis.json", copy.deepcopy(analysis))
        self.assertEqual({p.name: p.read_bytes() for p in out.iterdir()}, before)

    def test_a_minority_threshold_cannot_be_labelled_majority(self):
        self.fixture.config["prefix_snapshots"]["majority_threshold"] = 1
        with self.assertRaises(ValueError):
            self.workflow.prepare(self.fixture.write(), self.fixture.bundle)

    def test_adapter_rejects_other_country_and_manual_window_requires_reason(self):
        self.fixture.config["scope"]["country"] = "ZZ"
        with self.assertRaises(ValueError):
            self.workflow.prepare(self.fixture.write(), self.fixture.bundle)
        self.fixture.config["scope"]["country"] = "IR"
        self.prepare()
        with self.assertRaises(ValueError):
            self.workflow.window(self.fixture.bundle, "country", "2032-05-02T00:00:00Z",
                                 "2032-05-02T02:00:00Z", reason="")

    def test_synthetic_analysis_assembles_without_any_model(self):
        analysis = self.prepare()
        assembly = load_module("bgp_report_assembly")
        result = assembly.validate(analysis, "test-hash", assembly.make_plan(analysis, "test-hash", demo=True))
        self.assertEqual(result["model_run"], "not_claimed")

    def test_persisted_merge_keeps_real_source_and_detail_locations(self):
        analysis = self.prepare()
        assembly = load_module("bgp_report_assembly")
        base = self.fixture.root / "base_analysis"
        extra_dir = self.fixture.root / "extra_analysis"
        self.workflow.persist_result(base, "analysis.json", analysis)
        extra = self.workflow.window(self.fixture.bundle, "country", "2032-05-02T01:00:00Z",
                                     "2032-05-02T03:00:00Z", reason="独立窗口补充")
        self.workflow.persist_result(extra_dir, "window.json", extra)
        merged = assembly.merge_analysis(base / "analysis.json", [extra_dir / "window.json"])
        path = self.fixture.root / "new_directory" / "combined.json"
        path.parent.mkdir()
        path.write_text(json.dumps(merged))
        loaded, _ = assembly.load_analysis(path)
        for ref in loaded["source_refs"].values():
            target = Path(ref["row_ids_location"]["file"])
            self.assertTrue(target.is_absolute())
            self.assertTrue(target.exists())
        for spec in loaded.get("attachments", {}).values():
            self.assertTrue(Path(spec["file"]).is_absolute())
            self.assertTrue(Path(spec["file"]).exists())
        sidecar = Path(next(iter(loaded["source_refs"].values()))["row_ids_location"]["file"])
        sidecar.write_bytes(sidecar.read_bytes() + b"\n")
        with self.assertRaises(assembly.Invalid):
            assembly.load_analysis(path)


class AssemblySemanticTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.assembly = load_module("bgp_report_assembly")

    def analysis(self):
        def fact(fid, question, kind, value):
            return {"id": fid, "question": question, "kind": kind,
                    "metric": "fixture_metric", "unit": "精确前缀",
                    "time_window": {"start": "2032-05-02T00:00:00Z"},
                    "population": {"scope": "合成对象"}, "values": {"value": value},
                    "source_refs": ["source-fixture"], "limitations": ["不是用户数"]}
        return {
            "schema_version": 1,
            "input": {"hashes": {"fixture": "abc"}, "scope": {"collector": "test"}},
            "questions": [{"id": "q_scope"}, {"id": "q_activity"}, {"id": "q_paths"}],
            "facts": [fact("scope", "q_scope", "coverage", 8),
                      fact("activity", "q_activity", "peak", 10),
                      fact("reference", "q_activity", "reference", None)],
            "source_refs": {"source-fixture": {"table_id": "synthetic", "row_ids": ["r1"]}},
            "candidate_windows": [], "selection_log": [],
            "unsupported_questions": [{"question": "q_paths", "status": "unsupported",
                                       "reason": "没有路径输入"}],
        }

    def demo(self, analysis=None):
        analysis = self.analysis() if analysis is None else analysis
        return self.assembly.make_plan(analysis, "fixture-sha", demo=True)

    def test_invalid_fact_pointer_and_source_are_rejected(self):
        for kind in ("fact", "pointer", "source"):
            with self.subTest(kind=kind):
                analysis = self.analysis()
                plan = self.demo(analysis)
                claim = next(s for s in plan["sections"] if s["id"] == "q_scope")["claims"][0]
                if kind == "fact":
                    claim["fact_ids"] = ["missing"]
                elif kind == "pointer":
                    claim["template"] = "值为{{scope#/values/missing|raw}}。"
                else:
                    analysis["source_refs"] = {}
                with self.assertRaises(self.assembly.Invalid):
                    self.assembly.validate(analysis, "fixture-sha", plan)

    def test_missing_question_or_available_evidence_kind_is_rejected(self):
        for remove_kind_only in (False, True):
            with self.subTest(remove_kind_only=remove_kind_only):
                analysis = self.analysis()
                plan = self.demo(analysis)
                if remove_kind_only:
                    next(s for s in plan["sections"] if s["id"] == "q_activity")["claims"].pop()
                else:
                    plan["sections"] = [s for s in plan["sections"] if s["id"] != "q_activity"]
                with self.assertRaises(self.assembly.Invalid):
                    self.assembly.validate(analysis, "fixture-sha", plan)

    def test_changed_analysis_hash_and_unbound_number_are_rejected(self):
        analysis = self.analysis()
        with self.assertRaises(self.assembly.Invalid):
            self.assembly.validate(analysis, "changed-sha", self.demo(analysis))
        plan = self.demo(analysis)
        plan["sections"][0]["claims"][0]["template"] = "共有999个。"
        with self.assertRaises(self.assembly.Invalid):
            self.assembly.validate(analysis, "fixture-sha", plan)

    def test_not_run_cannot_be_relabelled_as_unsupported_model_draft(self):
        analysis = self.analysis()
        analysis["unsupported_questions"][0]["status"] = "not_run"
        plan = self.demo(analysis)
        self.assembly.validate(analysis, "fixture-sha", plan)
        plan["mode"] = "model_draft"
        with self.assertRaises(self.assembly.Invalid):
            self.assembly.validate(analysis, "fixture-sha", plan)

    def test_demo_is_explicit_unknown_is_not_zero_and_output_is_preserved(self):
        analysis = self.analysis()
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory) / "result"
            result = self.assembly.render(analysis, "fixture-sha", self.demo(analysis), out)
            self.assertEqual(result["mode"], "toolchain_demo")
            self.assertEqual(result["model_run"], "not_claimed")
            self.assertEqual(result["semantic_review"], "required")
            text = (out / "report.md").read_text()
            self.assertIn("无模型工具链演示", text)
            self.assertIn("Unknown", text)
            before = (out / "report.html").read_bytes()
            with self.assertRaises(self.assembly.Invalid):
                self.assembly.render(analysis, "fixture-sha", self.demo(analysis), out)
            self.assertEqual((out / "report.html").read_bytes(), before)

    def test_catalog_keeps_each_metric_and_required_subclass(self):
        analysis = self.analysis()
        activity = analysis["facts"][1]
        activity["kind"] = "activity_comparison"
        activity["metric"] = "announce"
        withdrawal = copy.deepcopy(activity)
        withdrawal.update(id="withdrawal", metric="withdraw")
        analysis["facts"].append(withdrawal)
        index = self.assembly.catalog(analysis)["all_fact_index"]
        self.assertEqual({f["id"] for f in index}, {f["id"] for f in analysis["facts"]})
        plan = self.demo(analysis)
        for section in plan["sections"]:
            section["claims"] = [c for c in section["claims"] if "withdrawal" not in c["fact_ids"]]
        with self.assertRaises(self.assembly.Invalid):
            self.assembly.validate(analysis, "fixture-sha", plan)

    def test_merge_requires_same_input_and_clears_only_completed_not_run(self):
        analysis = self.analysis()
        analysis["unsupported_questions"][0]["status"] = "not_run"
        supplement = copy.deepcopy(analysis)
        path_fact = copy.deepcopy(analysis["facts"][0])
        path_fact.update(id="path", question="q_paths", kind="path_comparison")
        supplement["facts"] = [path_fact]
        supplement["unsupported_questions"] = []
        with tempfile.TemporaryDirectory() as directory:
            a, b = Path(directory) / "base.json", Path(directory) / "extra.json"
            a.write_text(json.dumps(analysis))
            b.write_text(json.dumps(supplement))
            combined = self.assembly.merge_analysis(a, [b])
            self.assertFalse(any(u["question"] == "q_paths" for u in combined["unsupported_questions"]))
            self.assertEqual(len(combined["facts"]), 4)
            supplement["input"]["hashes"]["fixture"] = "different-input"
            b.write_text(json.dumps(supplement))
            with self.assertRaises(self.assembly.Invalid):
                self.assembly.merge_analysis(a, [b])

            supplement = copy.deepcopy(analysis)
            supplement["facts"][0]["values"]["value"] = 99
            b.write_text(json.dumps(supplement))
            with self.assertRaises(self.assembly.Invalid):
                self.assembly.merge_analysis(a, [b])

    def test_chart_version_and_content_are_bound_before_embedding(self):
        analysis = self.analysis()
        analysis["input"]["hashes"]["manifest"] = "bundle-sha"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            svg = root / "figure.svg"
            svg.write_bytes(b'<svg xmlns="http://www.w3.org/2000/svg"><text>fixture</text></svg>')
            spec = {"analysis_sha256": "fixture-sha", "bundle_manifest_sha256": "bundle-sha",
                    "charts": [{"id": "fixture", "question": "q_scope", "file": svg.name,
                                "sha256": hashlib.sha256(svg.read_bytes()).hexdigest()}]}
            path = root / "charts.json"
            path.write_text(json.dumps(spec))
            charts = self.assembly.load_charts(path, analysis, "fixture-sha")
            self.assertTrue(charts[0]["data_uri"].startswith("data:image/svg+xml;base64,"))
            with self.assertRaises(self.assembly.Invalid):
                self.assembly.load_charts(path, analysis, "other-analysis")
            svg.write_bytes(svg.read_bytes() + b"\n")
            with self.assertRaises(self.assembly.Invalid):
                self.assembly.load_charts(path, analysis, "fixture-sha")


class ReportBindingRegressionTests(unittest.TestCase):
    """改变日期、值与采样后验证旧失败机制，不用伊朗答案作为测试常量。"""

    @classmethod
    def setUpClass(cls):
        cls.workflow = load_module('bgp_report_workflow')
        cls.assembly = load_module('bgp_report_assembly')

    def make_fixture(self, mutate=None):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        fixture = SyntheticBundle(Path(directory.name))
        if mutate: mutate(fixture)
        self.workflow.prepare(fixture.write(), fixture.bundle)
        return fixture, self.workflow.analyze(fixture.bundle)

    def get(self, analysis, kind):
        return next(f for f in analysis['facts'] if f['kind'] == kind)

    def author_plan(self, analysis):
        plan = self.assembly.make_author_plan(analysis, 'sha')
        add_fixture_tables(self.assembly, analysis, plan)
        for section in plan['sections']:
            if section['id'] == 'q_activity':
                text = '通告峰值为参照的{{activity.announce#/values/event_max_to_reference_max|fixed2}}倍；撤回峰值为{{activity.withdraw#/values/event_peak|observation}}。'
            else:
                text = '本节先比较相同窗口内的已保存观察，再解释差异。'
            section['blocks'][0]['template'] = text
        return plan

    def test_declined_without_return_is_distinct_from_no_observed_decline_after_date_shift(self):
        for days, high, low in [(0, 173, 171), (97, 907, 902)]:
            def mutate(fixture):
                offset = timedelta(days=days)
                for row in fixture.country + fixture.asn:
                    for key in ('activity_start_utc', 'activity_end_exclusive_utc', 'resource_at_utc'):
                        row[key] = stamp(self.workflow.timestamp(row[key]) + offset)
                    row['utc_source_day'] = row['activity_start_utc'][:10]
                for key in ('start', 'end'):
                    fixture.config['scope'][key] = stamp(self.workflow.timestamp(fixture.config['scope'][key]) + offset)
                fixture.config['scope']['event_date'] = fixture.asn[24]['utc_source_day']
                for key in ('baseline', 'before', 'after'):
                    fixture.config['prefix_snapshots'][key] = stamp(self.workflow.timestamp(fixture.config['prefix_snapshots'][key]) + offset)
                for index, row in enumerate(fixture.asn): row['ipv4_24_blocks'] = high if index < 24 else low
            _, analysis = self.make_fixture(mutate)
            values = self.get(analysis, 'network_comparison')['values']
            self.assertEqual(values['event_status'], 'decline_not_reobserved')
            self.assertIsNone(values['event_reobserved'])
            self.assertEqual(values['low_observation']['value'], low)
            self.assertEqual(values['reference_median'], high)
            self.assembly.audit_bound_sources(analysis)
            broken = copy.deepcopy(analysis)
            values = self.get(broken, 'network_comparison')['values']
            values['event_status'] = 'no_observed_decline'
            with self.assertRaises(self.assembly.Invalid): self.assembly.analyze_contract(broken)

    def test_value_time_and_unit_mismatch_are_rejected_against_original_row(self):
        _, analysis = self.make_fixture()
        for key, value in [('at', '2032-05-02T04:00:00Z'), ('value', 1234), ('unit', 'exact_prefix')]:
            with self.subTest(key=key):
                bad = copy.deepcopy(analysis)
                self.get(bad, 'network_comparison')['values']['low_observation'][key] = value
                with self.assertRaises(self.assembly.Invalid): self.assembly.audit_bound_sources(bad)

    def test_as_partition_errors_and_balanced_but_wrong_counts_are_both_rejected(self):
        _, analysis = self.make_fixture()
        bad = copy.deepcopy(analysis)
        self.get(bad, 'prefix_transitions')['values']['R_to_R'] -= 1
        with self.assertRaisesRegex(self.assembly.Invalid, '闭合'): self.assembly.analyze_contract(bad)
        bad = copy.deepcopy(analysis)
        values = self.get(bad, 'prefix_transitions')['values']
        values['R_to_R'] -= 1; values['L_to_R'] += 1
        # 即使新解释字段也同步伪改得内部一致，仍须由原始状态检查识别错数。
        values['category_comparisons'] = self.workflow.prefix_category_comparisons(values)
        with self.assertRaisesRegex(self.assembly.Invalid, '原始状态'): self.assembly.audit_bound_sources(bad)

    def test_resource_dates_do_not_silently_inherit_activity_dates(self):
        def mutate(fixture):
            for index, row in enumerate(fixture.country[24:]): row['ipv4_24_blocks'] = 200 + index
        _, analysis = self.make_fixture(mutate)
        source_day = next(f['values'] for f in analysis['facts'] if f['kind'] == 'resource_daily' and f['time_window']['start'].startswith('2032-05-02'))
        at_day = next(v for v in self.get(analysis, 'resource_followup')['values']['daily_by_resource_at'] if v['day'] == '2032-05-02')
        self.assertEqual(source_day['median'], 211.5)
        self.assertEqual(at_day['median'], 210.5)
        self.assertEqual(source_day['last_observation']['at'], '2032-05-03T00:00:00Z')
        self.assertEqual(at_day['last_observation']['at'], '2032-05-02T23:00:00Z')
        self.assembly.audit_bound_sources(analysis)

    def test_short_windows_supply_whole_observations_and_forbid_mixed_leaves(self):
        fixture, _ = self.make_fixture()
        analysis = self.workflow.window(fixture.bundle, 'asn', '2032-05-02T01:00:00Z', '2032-05-02T04:00:00Z', asn=65001, reason='核对下降后的连续实际行')
        f = self.get(analysis, 'window_summary')
        self.assertEqual([(r['at'], r['value']) for r in f['values']['observations']],
                         [('2032-05-02T01:00:00Z', 80), ('2032-05-02T02:00:00Z', 80), ('2032-05-02T03:00:00Z', 90), ('2032-05-02T04:00:00Z', 90)])
        fs = {f['id']: f}; aliases = self.assembly.fact_aliases(analysis)
        with self.assertRaisesRegex(self.assembly.Invalid, '拆开'):
            self.assembly.expand_template('在{{window_summary.1#/values/observations/0/at}}为{{window_summary.1#/values/observations/2/value}}。', fs, aliases)
        text, _ = self.assembly.expand_template('观察为{{window_summary.1#/values/observations/2|observation}}。', fs, aliases)
        self.assertIn('2032-05-02 03:00:00 UTC', text)
        self.assertIn('90 个 IPv4 /24 地址块', text)

    def test_auto_tables_single_content_and_real_evidence_links(self):
        fixture, analysis = self.make_fixture()
        directory = fixture.root / 'analysis'
        self.workflow.persist_result(directory, 'analysis.json', analysis)
        loaded, sha = self.assembly.load_analysis(directory / 'analysis.json')
        plan = self.author_plan(loaded); plan['analysis_sha256'] = sha
        plan['title'] = '{{scope#/values/collector}} IPv4 路由观察'
        out = fixture.root / 'report'
        receipt = self.assembly.render(loaded, sha, plan, out)
        from html import unescape
        from urllib.parse import unquote
        import re
        document = json.loads((out / 'document_content.json').read_text())
        md, html = (out / 'report.md').read_text(), (out / 'report.html').read_text()
        for section in document['sections']:
            for block in section['blocks']:
                values = [block['text']] if block['type'] == 'paragraph' else [cell for row in block['rows'] for cell in row] + block['captions']
                for value in values:
                    self.assertIn(str(value), unescape(html))
                    self.assertIn(str(value).replace('|', '\\|'), md)
        self.assertNotIn('事实绑定草稿', html)
        self.assertNotIn('尚不能回答的问题', html)
        self.assertEqual(receipt['source_check']['status'], 'bound_bundle_values_checked')
        for link in re.findall(r'href="([^"]+)"', html):
            if not link.startswith('#'):
                self.assertTrue((out / unquote(link)).is_file(), link)

    def test_missing_event_rows_and_full_period_coverage_are_not_mixed(self):
        def mutate(fixture): fixture.asn.pop(30)
        _, analysis = self.make_fixture(mutate)
        values = self.get(analysis, 'network_comparison')['values']
        self.assertEqual((values['event_samples'], values['actual_samples']), (23, 47))
        self.assertEqual((values['event_missing_slots'], values['observed_slot_audit']['missing_slots']), (1, 1))
        self.assertNotEqual(values['event_window'], values['report_window'])

    def test_explicit_chart_placement_is_not_decided_by_first_question_use(self):
        fixture, analysis = self.make_fixture()
        plan = self.author_plan(analysis)
        for section in plan['sections']: section['chart_ids'] = []
        plan['sections'][-1]['chart_ids'] = ['figure']
        svg = fixture.root / 'figure.svg'
        svg.write_text('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L10 10"/></svg>')
        manifest = fixture.root / 'charts.json'
        manifest.write_text(json.dumps(dict(analysis_sha256='sha', bundle_manifest_sha256=analysis['input']['hashes']['manifest'], charts=[dict(id='figure', question='q_resource', file='figure.svg', sha256=hashlib.sha256(svg.read_bytes()).hexdigest(), title='合成资源图', caption='实际合成样本', width=100, height=100)])))
        out = fixture.root / 'report'
        self.assembly.render(analysis, 'sha', plan, out, manifest)
        html = (out / 'report.html').read_text()
        last_heading = plan['sections'][-1]['title']
        self.assertGreater(html.index('<figure>'), html.index('<h2>' + last_heading))

    def test_paths_object_unit_cannot_turn_pair_counts_into_endpoints(self):
        f = dict(id='p', kind='path_comparison', unit='exact_prefix_x_endpoint', population={'endpoint_count': 5, 'endpoint_pair_count': 35}, values={'counts': {'path_unchanged': 17}})
        fs = {'p': f}; aliases = {'paths': 'p'}
        with self.assertRaises(self.assembly.Invalid):
            self.assembly.expand_template('有{{paths#/values/counts/path_unchanged|number}}个端点。', fs, aliases)
        text, _ = self.assembly.expand_template('路径不变的有{{paths#/values/counts/path_unchanged|quantity}}。', fs, aliases)
        self.assertEqual(text, '路径不变的有17 组前缀 × 端点配对。')


class TwoWindowComparisonTests(unittest.TestCase):
    """用不同年份、ASN 和数量尺度重现跨对象参照、部分活动合计及散字段错配。"""

    @classmethod
    def setUpClass(cls):
        cls.workflow=load_module('bgp_report_workflow')
        cls.assembly=load_module('bgp_report_assembly')

    def fixture(self,mutate=None):
        temporary=tempfile.TemporaryDirectory();self.addCleanup(temporary.cleanup)
        fixture=SyntheticBundle(Path(temporary.name));start=datetime(2037,11,17,tzinfo=timezone.utc)
        for source in (fixture.country,fixture.asn):
            for index,row in enumerate(source):
                at=start+timedelta(hours=index)
                row.update(activity_start_utc=stamp(at),activity_end_exclusive_utc=stamp(at+timedelta(hours=1)),
                           resource_at_utc=stamp(at+timedelta(hours=1)),utc_source_day=at.date().isoformat(),
                           ipv4_24_blocks=9000 if source is fixture.country else 77)
                if source is fixture.asn:row.update(asn=65321,announce=[0,5,10,7,8,9][index] if index<6 else 1)
        for rows in (fixture.prefixes,fixture.metadata):
            for row in rows:
                if row['asn']==65001:row['asn']=65321
        fixture.config['scope'].update(start=stamp(start),end=stamp(start+timedelta(days=2)),event_date='2037-11-18')
        fixture.config['prefix_snapshots'].update(baseline=stamp(start),before=stamp(start+timedelta(days=1)),after=stamp(start+timedelta(days=2)))
        if mutate:mutate(fixture)
        self.workflow.prepare(fixture.write(),fixture.bundle)
        return fixture

    def compare(self,fixture,series='asn',metric='all',start='2037-11-17T03:00:00Z',end='2037-11-17T06:00:00Z',reference_start='2037-11-17T00:00:00Z'):
        return self.workflow.compare_windows(fixture.bundle,series,reference_start,'2037-11-17T03:00:00Z',start,end,
                                             asn=65321 if series=='asn' else None,metric=metric,reason='同对象两窗合成检查')

    def one(self,analysis,metric):
        return next(f for f in analysis['facts'] if f['metric']==metric)

    def test_sparse_network_uses_own_reference_not_country_scale(self):
        def mutate(fixture):
            fixture.asn[4]['ipv4_24_blocks']='';fixture.asn[4]['announce']='';fixture.asn.pop(1)
        fixture=self.fixture(mutate);analysis=self.compare(fixture)
        resource=self.one(analysis,'resource')['values'];activity=self.one(analysis,'announce')['values']
        self.assertEqual(resource['sample_reference_median'],77)
        self.assertEqual(resource['sample_status'],'no_observed_decline')
        self.assertEqual((resource['reference']['expected_slots'],resource['reference']['observed_rows'],resource['reference']['known_values']),(3,2,2))
        self.assertEqual((resource['comparison']['observed_rows'],resource['comparison']['known_values']),(3,2))
        self.assertFalse(resource['comparable_summary']['qualified'])
        self.assertEqual((activity['reference']['known_sample_sum'],activity['comparison']['known_sample_sum']),(10,16))
        self.assertIsNone(activity['reference']['complete_window_total']);self.assertIsNone(activity['comparison']['complete_window_total'])
        self.assertIsNone(activity['comparable_summary']['relative_change'])
        country=self.compare(fixture,'country');self.assertEqual(self.one(country,'resource')['values']['sample_reference_median'],9000)
        self.assembly.audit_bound_sources(analysis)
        bad=copy.deepcopy(analysis);self.one(bad,'resource')['values']['sample_reference_median']=9000
        with self.assertRaises(self.assembly.Invalid):self.assembly.audit_bound_sources(bad)

    def test_aligned_resource_and_activity_boundaries_assign_shared_endpoint_once(self):
        fixture=self.fixture();analysis=self.compare(fixture)
        for metric in ('resource','announce','withdraw'):
            values=self.one(analysis,metric)['values'];a,b=values['reference'],values['comparison']
            self.assertEqual(a['last_observation']['at'],'2037-11-17T03:00:00Z')
            self.assertEqual(b['first_observation']['at'],'2037-11-17T04:00:00Z')
            self.assertEqual(b['first_observation']['activity_start'],'2037-11-17T03:00:00Z')
            self.assertTrue(a['complete_window']);self.assertTrue(b['complete_window'])
            refs=analysis['source_refs'];self.assertFalse(set(refs[a['source_ref']]['row_ids'])&set(refs[b['source_ref']]['row_ids']))
        activity=self.one(analysis,'announce')['values']
        self.assertEqual((activity['reference']['complete_window_total'],activity['comparison']['complete_window_total']),(15,24))
        self.assertAlmostEqual(activity['comparable_summary']['relative_change'],.6)

    def test_activity_zero_unknown_and_unequal_duration_have_distinct_qualifications(self):
        for variant in ('zero','unknown','unequal'):
            def mutate(fixture):
                if variant!='unequal':
                    for row in fixture.asn[:6]:row['announce']='' if variant=='unknown' else 0
            fixture=self.fixture(mutate)
            result=self.one(self.compare(fixture,metric='announce',end='2037-11-17T05:00:00Z' if variant=='unequal' else '2037-11-17T06:00:00Z'),'announce')['values']
            if variant=='zero':
                self.assertEqual(result['reference']['known_sample_sum'],0);self.assertEqual(result['reference']['complete_window_total'],0)
                self.assertTrue(result['comparable_summary']['qualified']);self.assertEqual(result['comparable_summary']['difference'],0)
                self.assertEqual(result['comparable_summary']['ratio_status'],'zero_reference')
            elif variant=='unknown':
                self.assertIsNone(result['reference']['known_sample_sum']);self.assertIsNone(result['reference']['complete_window_total'])
                self.assertFalse(result['comparable_summary']['qualified'])
            else:
                self.assertTrue(result['reference']['complete_window']);self.assertTrue(result['comparison']['complete_window'])
                self.assertEqual(result['comparable_summary']['status'],'unequal_window_duration')
            self.assertIsNone(result['comparable_summary']['relative_change'])

    def test_partial_boundary_keeps_resources_but_only_complete_activity_intervals(self):
        fixture=self.fixture();analysis=self.compare(fixture,reference_start='2037-11-17T00:30:00Z')
        resource=self.one(analysis,'resource')['values']['reference'];activity=self.one(analysis,'announce')['values']['reference']
        self.assertEqual((resource['expected_slots'],resource['observed_rows']),(3,3))
        self.assertEqual((activity['expected_slots'],activity['observed_rows']),(2,2))
        self.assertEqual(activity['first_observation']['activity_start'],'2037-11-17T01:00:00Z')
        self.assertEqual(activity['known_sample_sum'],15);self.assertIsNone(activity['complete_window_total'])
        self.assembly.audit_bound_sources(analysis)

    def test_resource_decline_and_reobservation_remain_sample_scoped_with_a_gap(self):
        # 改变低点、参照与后续值，核对状态由同对象原始样本得出，缺槽仍禁止完整窗比较。
        def mutate(fixture):
            fixture.asn[3]['ipv4_24_blocks']=22
            fixture.asn[5]['ipv4_24_blocks']=81
            fixture.asn.pop(4)
        fixture=self.fixture(mutate);analysis=self.compare(fixture,metric='resource')
        values=self.one(analysis,'resource')['values']
        self.assertEqual(values['sample_status'],'decline_then_reobserved')
        self.assertEqual((values['comparison']['minimum_observation']['at'],values['comparison']['minimum_observation']['value']),('2037-11-17T04:00:00Z',22))
        self.assertEqual((values['first_reobserved']['at'],values['first_reobserved']['value']),('2037-11-17T06:00:00Z',81))
        self.assertAlmostEqual(values['sample_minimum_drop_fraction'],55/77)
        self.assertFalse(values['comparable_summary']['qualified'])
        self.assertIsNone(values['comparable_summary']['relative_change'])
        self.assembly.audit_bound_sources(analysis)

    def test_no_observation_is_unknown_and_not_known_zero(self):
        fixture=self.fixture()
        result=self.workflow.compare_windows(fixture.bundle,'asn','2037-11-17T00:00:00Z','2037-11-17T03:00:00Z',
                    '2037-11-17T03:00:00Z','2037-11-17T06:00:00Z',asn=65333,reason='未保存的合成对象')
        self.assertIsNone(self.one(result,'resource')['values']['sample_reference_median'])
        self.assertEqual(self.one(result,'resource')['values']['sample_status'],'unknown')
        self.assertIsNone(self.one(result,'announce')['values']['reference']['known_sample_sum'])
        self.assembly.audit_bound_sources(result)

    def test_comparison_scoped_questions_render_and_merge_without_changing_contract(self):
        fixture=self.fixture();analysis=self.compare(fixture)
        self.assertEqual({q['id'] for q in analysis['questions']},{'q_resource','q_activity'})
        plan=self.assembly.make_author_plan(analysis,'sha')
        add_fixture_tables(self.assembly,analysis,plan)
        for section in plan['sections']:section['blocks'][0]['template']='同一对象的两个窗口按实际已知样本比较。'
        out=fixture.root/'report';self.assembly.render(analysis,'sha',plan,out)
        page=(out/'report.html').read_text();self.assertIn('77',page);self.assertIn('完整窗口总量',page)
        base=self.workflow.analyze(fixture.bundle);self.workflow.persist_result(fixture.root/'base','analysis.json',base)
        self.workflow.persist_result(fixture.root/'extra','compare_windows.json',analysis)
        merged=self.assembly.merge_analysis(fixture.root/'base/analysis.json',[fixture.root/'extra/compare_windows.json'])
        self.assertEqual(len(merged['questions']),7)
        self.assertEqual(sum(f['kind']=='two_window_comparison' for f in merged['facts']),3)
        extra_path=fixture.root/'extra/compare_windows.json';wrong=json.loads(extra_path.read_text())
        wrong['questions'][0]['text']='另一个含义不同的问题';extra_path.write_text(json.dumps(wrong))
        with self.assertRaises(self.assembly.Invalid):self.assembly.merge_analysis(fixture.root/'base/analysis.json',[extra_path])

    def test_bound_model_draft_rejects_legacy_time_value_pair_but_preserves_statistics_and_old_reads(self):
        def mutate(fixture):
            fixture.asn[24]['ipv4_24_blocks']=21;fixture.asn[-1]['ipv4_24_blocks']=93
            fixture.country[24]['ipv4_24_blocks']=8000
        fixture=self.fixture(mutate);analysis=self.workflow.analyze(fixture.bundle)
        network=next(f for f in analysis['facts'] if f['kind']=='network_comparison')['values']
        self.assertEqual((network['low_observation']['value'],network['last_value']),(21,93))
        plan=self.assembly.make_author_plan(analysis,'sha')
        add_fixture_tables(self.assembly,analysis,plan)
        for section in plan['sections']:
            section['blocks'][0]['template']='活动峰值为{{activity.announce#/values/event_max_to_reference_max|number}}。' if section['id']=='q_activity' else '本节核对实际保存样本。'
        plan['sections'][0]['blocks'].append(dict(type='paragraph',template='低点{{network.AS65321#/values/low_at|utc}}为{{network.AS65321#/values/last_value|number}}。'))
        with self.assertRaisesRegex(self.assembly.Invalid,'旧观察字段'):self.assembly.validate(analysis,'sha',plan)
        plan['mode']='toolchain_demo';self.assembly.validate(analysis,'sha',plan)
        plan['mode']='model_draft';unbound=copy.deepcopy(analysis);unbound.pop('input_bundle')
        self.assertEqual(self.assembly.validate(unbound,'sha',plan)['source_check']['status'],'legacy_source_ids_only')
        plan['sections'][0]['blocks'][-1]['template']='低点观察为{{network.AS65321#/values/low_observation|observation}}；窗口中位数{{network.AS65321#/values/event_distribution/median|number}}。'
        plan['sections'][0]['blocks'].append(dict(type='paragraph',template='变化前实际观察为{{changes#/values/observed_changes/0/before|observation}}。'))
        self.assertEqual(self.assembly.validate(analysis,'sha',plan)['point_binding_policy'],'bound_model_draft_whole_observations')

    def test_only_known_machine_labels_are_translated_for_display(self):
        for raw,expected in [('two_discrete_snapshots','两个离散观察时点'),('resources (start,end]','资源时点按左开右闭窗口选取')]:
            value={'start':'2037-11-17T00:00:00Z','end':'2037-11-17T03:00:00Z','boundary':raw}
            displayed=self.assembly.formatted(value,'window');self.assertIn(expected,displayed);self.assertNotIn(raw,displayed)
            self.assertEqual(value['boundary'],raw)
        self.assertEqual(self.assembly.DISPLAY_TERMS['endpoint_state_transitions_not_raw_announce_or_withdraw'],'逐端点状态变化，不代表原始通告或撤回记录')


class AuthorStartAndDirectionTests(unittest.TestCase):
    """正文默认、主动选表和有符号变化的回归，不预写事件答案。"""

    @classmethod
    def setUpClass(cls):
        cls.workflow=load_module('bgp_report_workflow')
        cls.assembly=load_module('bgp_report_assembly')

    fixture=TwoWindowComparisonTests.fixture
    compare=TwoWindowComparisonTests.compare

    def test_fact_index_exposes_actual_windows_without_reordering_aliases(self):
        # 同一窗口的不同选择规则以及后加入的较早窗口，都保留真实元数据而不推断阶段。
        fixture=self.fixture();manifest,tables=self.workflow.load_bundle(fixture.bundle)
        analysis=self.workflow.envelope(manifest)
        for index,(start,end) in enumerate([(6,9),(6,9),(1,4)]):
            self.workflow.summarize_window(analysis,'asn',tables['asn'],
                f'2037-11-17T{start:02}:00:00Z',f'2037-11-17T{end:02}:00:00Z',
                dict(asn=65321,selection_rule=f'fixture-rule-{index}'),kind='low_window_summary')
        aliases=self.assembly.fact_aliases(analysis);options=self.assembly.authoring_options(analysis)
        self.assertEqual([(item['alias'],item['id']) for item in options['fact_index']],list(aliases.items()))
        for item,fact in zip(options['fact_index'],analysis['facts']):
            self.assertEqual(set(item),{'alias','id','kind','metric','unit','population','time_window'})
            self.assertEqual({k:v for k,v in item.items() if k!='alias'},
                             {k:fact[k] for k in ('id','kind','metric','unit','population','time_window')})
        items=options['fact_index']
        self.assertEqual(items[0]['time_window'],items[1]['time_window'])
        self.assertNotEqual(items[0]['population'],items[1]['population'])
        self.assertLess(items[2]['time_window']['start'],items[0]['time_window']['start'])
        self.assertEqual(options['questions'][0]['fact_aliases'],list(aliases))

    def path_fixture(self):
        # 路径数据只在本地合成；完整限定条件故意带执行细节，用来区分正文与附录。
        def mutate(fixture):
            prefixes=['10.8.0.0/24','10.8.1.0/24']
            peers=[dict(peer_id=f'fixture-peer-{n}',peer_asn=65240+n,peer_ip=f'192.0.2.{n+1}') for n in range(2)]
            before=[dict(prefix=prefix,peer_id=peer['peer_id'],status='present',as_path=[peer['peer_asn'],65321],origin_asn=65321)
                    for prefix in prefixes for peer in peers]
            after=copy.deepcopy(before);after[0]['as_path']=[65240,65444,65321]
            raw=dict(prefixes=prefixes,peers=peers,before=before,after=after,
                     freeze=dict(window_start_utc='2037-11-17T03:00:00Z',window_end_exclusive_utc='2037-11-17T06:00:00Z',
                                 state_cut_rule='fixture epoch=213 line=87；按记录序号截取'),
                     qualification=dict(conditional_on=['fixture 采集文件完整条件','fixture 未记录会话重置条件'],
                         source_capture_and_session_continuity_proven=False,same_second_order='fixture 同秒来源顺序'))
            path=fixture.source/'path.json';path.write_text(json.dumps(raw))
            fixture.config['sources']['path_input_json']=str(path)
        return self.fixture(mutate)

    def test_explicit_path_tables_keep_scope_and_move_full_conditions_to_evidence(self):
        fixture=self.path_fixture();analysis=self.workflow.path_compare(fixture.bundle)
        analysis['questions']=[q for q in analysis['questions'] if q['id']=='q_paths']
        fact=analysis['facts'][0];unchanged=copy.deepcopy(fact)
        plan=dict(schema_version=1,mode='model_draft',analysis_sha256='sha',title='路径观察',
                  sections=[dict(id='paths',title='同一端点前后路径',blocks=[
                      dict(type='table',table='path_groups'),dict(type='table',table='path_examples')])],
                  evidence_appendix=[fact['id']],unsupported_answers=[])
        self.assembly.render(analysis,'sha',plan,fixture.root/'paths')
        body,appendix=(fixture.root/'paths/report.md').read_text().split('## 方法与证据附录',1)
        self.assertIn('2 个前缀 × 2 个端点 = 4 组配对',body)
        self.assertIn('2037-11-17 03:00',body);self.assertIn('2037-11-17 06:00',body)
        self.assertIn('65240 65444 65321',body)
        self.assertIn(fact['population']['selection'],body)
        self.assertIn('采集与会话连续性等解释条件尚未验证',body)
        for detail in [fact['time_window']['cut_rule'],*fact['time_window']['qualification']['conditional_on'],
                       fact['time_window']['qualification']['same_second_order'],*fact['limitations']]:
            self.assertNotIn(detail,body);self.assertIn(detail,appendix)
        index=json.loads((fixture.root/'paths/evidence_index.json').read_text())
        self.assertEqual(index['facts'][0]['fact'],unchanged);self.assertEqual(fact,unchanged)
        self.assertIn('#fact-'+fact['id'],body)

    def test_full_author_start_has_no_automatic_tables_and_options_match_available_facts(self):
        fixture=self.fixture();analysis=self.workflow.analyze(fixture.bundle)
        plan=self.assembly.make_author_plan(analysis,'sha')
        self.assertTrue(plan['sections'])
        self.assertTrue(all(block['type']=='paragraph' for section in plan['sections'] for block in section['blocks']))
        self.assertEqual(set(plan['evidence_appendix']),{f['id'] for f in analysis['facts']})
        with self.assertRaises(self.assembly.Invalid):self.assembly.validate(analysis,'sha',plan)
        options=self.assembly.authoring_options(analysis)
        tables={t['table'] for t in options['optional_tables']}
        self.assertTrue({'resource_days','networks','network_coverage','network_followup','prefix_pairs'}<=tables)
        self.assertFalse({'path_groups','path_examples','window_resources','window_activity'}&tables)
        aliases=self.assembly.fact_aliases(analysis)
        for question in options['questions']:
            self.assertGreater(len(question['questions']),1)
            for alias in question['fact_aliases']:
                fact=next(f for f in analysis['facts'] if f['id']==aliases[alias])
                self.assertEqual(fact['question'],question['question_id'])
        for table in options['optional_tables']:
            self.assertTrue(self.assembly.evidence_table(table['block']['table'],analysis)['rows'])

    def test_two_window_author_can_render_prose_then_explicitly_place_a_table(self):
        fixture=self.fixture();analysis=self.compare(fixture,metric='resource')
        path=fixture.root/'analysis';self.workflow.persist_result(path,'compare_windows.json',analysis)
        draft=fixture.root/'draft'
        self.assertEqual(self.assembly.main(['author-init','--analysis',str(path/'compare_windows.json'),'--out',str(draft)]),0)
        loaded,sha=self.assembly.load_analysis(path/'compare_windows.json')
        plan=json.loads((draft/'plan.json').read_text());options=json.loads((draft/'写作辅助.json').read_text())
        self.assertEqual([t['table'] for t in options['optional_tables']],['window_resources'])
        plan['sections'][0]['blocks'][0]['template']='比较窗最低观察为{{compare.AS65321.resource.1#/values/comparison/minimum_observation|observation}}，中位数相对参照{{compare.AS65321.resource.1#/values/comparable_summary/relative_change|change}}。'
        self.assembly.render(loaded,sha,plan,fixture.root/'prose')
        content=json.loads((fixture.root/'prose/document_content.json').read_text())
        self.assertTrue(all(block['type']=='paragraph' for section in content['sections'] for block in section['blocks']))
        self.assertIn('2037-11-17',(fixture.root/'prose/report.md').read_text())
        self.assertNotIn('写作辅助',(fixture.root/'prose/report.md').read_text())
        plan['sections'].append(dict(id='details',title='观察明细',blocks=[options['optional_tables'][0]['block']]))
        self.assembly.render(loaded,sha,plan,fixture.root/'with_table')
        content=json.loads((fixture.root/'with_table/document_content.json').read_text())
        self.assertEqual([block['type'] for block in content['sections'][-1]['blocks']],['table'])

    def test_direction_formatter_preserves_signed_ratio_meaning_and_unknown(self):
        cases=[(.1284,'上升 12.84%'),(-.075,'下降 7.50%'),(0,'不变'),(-0.0,'不变'),
               (None,'Unknown'),(-.0000001,'下降不足 0.01%')]
        for value,expected in cases:
            self.assertEqual(self.assembly.formatted(value,'change'),expected)
        self.assertEqual(self.assembly.formatted(-.075,'percent2'),'-7.50%')
        for invalid in (True,'0.12',float('nan')):
            with self.assertRaises(self.assembly.Invalid):self.assembly.formatted(invalid,'change')

    def test_negative_direction_conflict_is_rejected_only_for_bound_drafts_and_change_is_scoped(self):
        # 变化来自不同年代的合成源行；检查负增量不会被方向词重复取反。
        def mutate(fixture):
            for index,row in enumerate(fixture.asn):row['ipv4_24_blocks']=200 if index<3 else 170
        fixture=self.fixture(mutate);analysis=self.compare(fixture,metric='resource')
        plan=self.assembly.make_author_plan(analysis,'sha');block=plan['sections'][0]['blocks'][0]
        token='{{compare.AS65321.resource.1#/values/comparable_summary/relative_change|percent2}}'
        for wording in ('相对参照下降 '+token+'。','相对参照上升了 '+token+'。'):
            block['template']=wording
            with self.assertRaisesRegex(self.assembly.Invalid,'方向词'):self.assembly.validate(analysis,'sha',plan)
        plan['mode']='toolchain_demo';self.assembly.validate(analysis,'sha',plan)
        plan['mode']='model_draft';legacy=copy.deepcopy(analysis);legacy.pop('input_bundle')
        self.assembly.validate(legacy,'sha',plan)
        block['template']='相对变化为'+token+'。'
        receipt=self.assembly.validate(analysis,'sha',plan)
        self.assertIn('-15.00%',receipt['rendered_sections'][0]['blocks'][0]['text'])
        self.assertIn('known_direction_sign_conflicts',receipt['checks'])
        block['template']='相对参照'+token.replace('|percent2','|change')+'。'
        self.assertIn('下降 15.00%',self.assembly.validate(analysis,'sha',plan)['rendered_sections'][0]['blocks'][0]['text'])
        block['template']='比值为{{compare.AS65321.resource.1#/values/comparable_summary/ratio|change}}。'
        with self.assertRaisesRegex(self.assembly.Invalid,'有符号相对变化'):self.assembly.validate(analysis,'sha',plan)


class ProseAndTableBindingTests(unittest.TestCase):
    """完整观察的自然短语、结构泄漏、表引用与两类覆盖，只使用合成输入。"""

    @classmethod
    def setUpClass(cls):
        cls.workflow=load_module('bgp_report_workflow')
        cls.assembly=load_module('bgp_report_assembly')

    fixture=TwoWindowComparisonTests.fixture
    compare=TwoWindowComparisonTests.compare
    path_fixture=AuthorStartAndDirectionTests.path_fixture

    def prose_plan(self,analysis):
        plan=self.assembly.make_author_plan(analysis,'sha')
        for section in plan['sections']:
            alias='compare.AS65321.'+('resource' if section['id']=='q_resource' else 'announce')+'.1'
            section['blocks'][0]['template']='所选记录为{{'+alias+'#/values/comparison/first_observation|observation_prose}}。'
        return plan

    def test_resource_activity_zero_unknown_and_same_text_render_from_complete_records(self):
        # 变化后的数值来自真实 fixture 行；新格式保留同一记录的时刻、完整活动区间及零/未知差别。
        def mutate(fixture):
            for row in fixture.asn[:3]:row['ipv4_24_blocks']=310
            fixture.asn[3]['ipv4_24_blocks']=225;fixture.asn[4]['ipv4_24_blocks']=0;fixture.asn[5]['ipv4_24_blocks']=''
            fixture.asn[3]['announce']=0;fixture.asn[5]['announce']='';fixture.asn[3]['withdraw']=6
        fixture=self.fixture(mutate);analysis=self.compare(fixture);plan=self.prose_plan(analysis)
        plan['sections'][0]['blocks'][0]['template']='资源从{{compare.AS65321.resource.1#/values/reference/first_observation|observation_prose}}降至{{compare.AS65321.resource.1#/values/comparison/first_observation|observation_prose}}；最低记录{{compare.AS65321.resource.1#/values/comparison/minimum_observation|observation_prose}}；末记录{{compare.AS65321.resource.1#/values/comparison/last_observation|observation_prose}}。'
        plan['sections'][1]['blocks'][0]['template']='通告为{{compare.AS65321.announce.1#/values/comparison/first_observation|observation_prose}}，末记录为{{compare.AS65321.announce.1#/values/comparison/last_observation|observation_prose}}；撤回为{{compare.AS65321.withdraw.1#/values/comparison/first_observation|observation_prose}}。'
        self.assembly.render(analysis,'sha',plan,fixture.root/'natural')
        content=json.loads((fixture.root/'natural/document_content.json').read_text())
        text='\n'.join(b['text'] for s in content['sections'] for b in s['blocks'])
        for expected in ('310 个 IPv4 /24 地址块（2037-11-17 01:00 UTC）',
                         '225 个 IPv4 /24 地址块（2037-11-17 04:00 UTC）',
                         '0 个 IPv4 /24 地址块（2037-11-17 05:00 UTC）',
                         'Unknown 个 IPv4 /24 地址块（2037-11-17 06:00 UTC）',
                         '0 条通告记录（2037-11-17 03:00 UTC 至 2037-11-17 04:00 UTC，左闭右开）',
                         'Unknown 条通告记录（2037-11-17 05:00 UTC 至 2037-11-17 06:00 UTC，左闭右开）',
                         '6 条撤回记录（2037-11-17 03:00 UTC 至 2037-11-17 04:00 UTC，左闭右开）'):
            self.assertIn(expected,text)
            self.assertIn(expected,(fixture.root/'natural/report.md').read_text())
            self.assertIn(expected,(fixture.root/'natural/report.html').read_text())
        point=analysis['facts'][0]['values']['comparison']['first_observation']
        self.assertEqual(self.assembly.formatted(point,'observation'),'2037-11-17 04:00:00 UTC：225 个 IPv4 /24 地址块')
        self.assertEqual(self.assembly.formatted(None,'observation_prose'),'Unknown')

    def test_prose_times_keep_nonzero_seconds_fractional_seconds_and_timezone(self):
        point=dict(type='observation',at='2044-05-09T12:34:56.123450+01:00',value=27,
                   metric='resource',unit='ipv4_24_covered_block')
        self.assertEqual(self.assembly.formatted(point,'observation_prose'),
                         '27 个 IPv4 /24 地址块（2044-05-09 11:34:56.12345 UTC）')
        for at,expected in [('2044-05-09T11:34:00Z','2044-05-09 11:34 UTC'),
                            ('2044-05-09T11:34:07Z','2044-05-09 11:34:07 UTC'),
                            ('2044-05-09T11:34:00.000001Z','2044-05-09 11:34:00.000001 UTC')]:
            point['at']=at;self.assertIn(expected,self.assembly.formatted(point,'observation_prose'))

    def test_prose_cannot_bypass_source_binding_or_split_observations(self):
        fixture=self.fixture();analysis=self.compare(fixture,metric='resource');plan=self.prose_plan(analysis)
        for field,wrong in [('at','2037-11-17T05:00:00Z'),('value',78),('unit','accepted_route_element')]:
            bad=copy.deepcopy(analysis);bad['facts'][0]['values']['comparison']['first_observation'][field]=wrong
            with self.assertRaises(self.assembly.Invalid):self.assembly.validate(bad,'sha',plan)
        plan['sections'][0]['blocks'][0]['template']='时刻{{compare.AS65321.resource.1#/values/comparison/first_observation/at|utc}}，值{{compare.AS65321.resource.1#/values/comparison/first_observation/value|number}}。'
        with self.assertRaisesRegex(self.assembly.Invalid,'完整 observation'):self.assembly.validate(analysis,'sha',plan)

    def test_structured_raw_is_rejected_in_bound_body_and_kept_in_legacy_and_appendix(self):
        fixture=self.path_fixture();analysis=self.workflow.path_compare(fixture.bundle)
        analysis['questions']=[q for q in analysis['questions'] if q['id']=='q_paths']
        plan=self.assembly.make_author_plan(analysis,'sha');block=plan['sections'][0]['blocks'][0]
        for token in ('{{paths#/values/examples/0|raw}}','{{paths#/values/examples|raw}}','{{paths#/values/examples/0}}'):
            block['template']='路径记录为'+token+'。'
            with self.assertRaisesRegex(self.assembly.Invalid,'dict/list'):self.assembly.validate(analysis,'sha',plan)
        plan['mode']='toolchain_demo'
        self.assertEqual(self.assembly.validate(analysis,'sha',plan)['structured_value_policy'],'legacy_or_demo_raw_structures_allowed')
        plan['mode']='model_draft';legacy=copy.deepcopy(analysis);legacy.pop('input_bundle')
        self.assertEqual(self.assembly.validate(legacy,'sha',plan)['structured_value_policy'],'legacy_or_demo_raw_structures_allowed')
        block['template']='案例前缀为{{paths#/values/examples/0/prefix|raw}}；详见路径案例表。';block['table_refs']=['path_examples']
        plan['sections'][0]['blocks'].append(dict(type='table',table='path_examples'))
        self.assembly.render(analysis,'sha',plan,fixture.root/'no_raw_body')
        body,_=(fixture.root/'no_raw_body/report.md').read_text().split('## 方法与证据附录',1)
        self.assertNotIn('"before_normalized_path"',body)
        evidence=json.loads((fixture.root/'no_raw_body/evidence_index.json').read_text())
        self.assertEqual(evidence['facts'][0]['fact'],analysis['facts'][0])

    def test_explicit_table_refs_resolve_real_later_blocks_and_reject_missing_types(self):
        fixture=self.fixture();analysis=self.compare(fixture,metric='resource');plan=self.prose_plan(analysis)
        block=plan['sections'][0]['blocks'][0];block['template']+='详见资源比较表。';block['table_refs']=['window_resources']
        with self.assertRaisesRegex(self.assembly.Invalid,'真实表格块不存在'):self.assembly.validate(analysis,'sha',plan)
        plan['sections'].append(dict(id='details',title='明细',blocks=[dict(type='table',table='window_resources')]))
        receipt=self.assembly.validate(analysis,'sha',plan)
        self.assertEqual(receipt['rendered_sections'][0]['blocks'][0]['table_refs'],['window_resources'])
        block['table_refs']=['window_activity']
        with self.assertRaisesRegex(self.assembly.Invalid,'真实表格块不存在'):self.assembly.validate(analysis,'sha',plan)
        for bad in ('window_resources',['window_resources','window_resources'],[None]):
            block['table_refs']=bad
            with self.assertRaises(self.assembly.Invalid):self.assembly.validate(analysis,'sha',plan)
        block.pop('table_refs');self.assembly.validate(analysis,'sha',plan)

    def test_zero_table_guard_only_catches_declared_known_patterns(self):
        fixture=self.fixture();analysis=self.compare(fixture,metric='resource');plan=self.prose_plan(analysis)
        block=plan['sections'][0]['blocks'][0];base=block['template']
        for promise in ('时刻和门槛见表格与证据附录。','分项见路径分组表。','具体路径由路径案例表绑定给出。'):
            block['template']=base+promise
            with self.assertRaisesRegex(self.assembly.Invalid,'没有任何表格块'):self.assembly.validate(analysis,'sha',plan)
        legacy=copy.deepcopy(analysis);legacy.pop('input_bundle');self.assembly.validate(legacy,'sha',plan)
        plan['mode']='toolchain_demo';self.assembly.validate(analysis,'sha',plan);plan['mode']='model_draft'
        for neutral in ('可见资源的表述以来源为准。','原表是输入来源。','其余明细如下所列。'):
            block['template']=base+neutral;self.assembly.validate(analysis,'sha',plan)

    def test_body_and_actual_appendix_coverage_are_distinct_without_forcing_all_facts_into_prose(self):
        # 留一类活动事实仅作证据附录，检查回执忠实报告位置，不把引用覆盖升级成语义完成。
        fixture=self.fixture();analysis=self.compare(fixture);plan=self.prose_plan(analysis)
        by_metric={f['metric']:f['id'] for f in analysis['facts']}
        receipt=self.assembly.validate(analysis,'sha',plan)
        self.assertEqual(set(receipt['body_fact_ids']),{by_metric['resource'],by_metric['announce']})
        self.assertEqual(set(receipt['appendix_fact_ids']),set(by_metric.values()))
        self.assertEqual(receipt['appendix_only_fact_ids'],[by_metric['withdraw']])
        counts={row['question_id']:row for row in receipt['coverage']['by_question']}
        self.assertEqual(counts['q_activity'],dict(question_id='q_activity',available_fact_count=2,
                         body_fact_count=1,appendix_fact_count=2,appendix_only_fact_count=1))
        self.assertEqual(receipt['semantic_review'],'required')
        self.assertEqual(receipt['status'],'structural_pass_semantics_unreviewed')
        self.assembly.render(analysis,'sha',plan,fixture.root/'coverage')
        evidence=json.loads((fixture.root/'coverage/evidence_index.json').read_text())
        self.assertEqual({row['fact']['id'] for row in evidence['facts']},set(receipt['appendix_fact_ids']))


class ProcessGuideAndCalendarDayTests(unittest.TestCase):
    """时序读取与资源归日回归；相同样本数不能代替原行集合核对。"""

    @classmethod
    def setUpClass(cls):
        cls.workflow = load_module('bgp_report_workflow')
        cls.assembly = load_module('bgp_report_assembly')

    def fixture(self, mutate=None):
        directory = tempfile.TemporaryDirectory(); self.addCleanup(directory.cleanup)
        fixture = SyntheticBundle(Path(directory.name))
        # 更换年份、ASN 和量级；午夜归属差异由明确数列构造，不借真实事件答案。
        offset = datetime(2041, 6, 9, tzinfo=timezone.utc) - self.workflow.timestamp(fixture.config['scope']['start'])
        for row in fixture.country + fixture.asn:
            for key in ('activity_start_utc', 'activity_end_exclusive_utc', 'resource_at_utc'):
                row[key] = stamp(self.workflow.timestamp(row[key]) + offset)
            row['utc_source_day'] = row['activity_start_utc'][:10]
        for key in ('start', 'end'):
            fixture.config['scope'][key] = stamp(self.workflow.timestamp(fixture.config['scope'][key]) + offset)
        fixture.config['scope']['event_date'] = '2041-06-10'
        for key in ('baseline', 'before', 'after'):
            fixture.config['prefix_snapshots'][key] = stamp(self.workflow.timestamp(fixture.config['prefix_snapshots'][key]) + offset)
        for row in fixture.asn + fixture.prefixes + fixture.metadata:
            row['asn'] += 230
        for i, row in enumerate(fixture.country): row['ipv4_24_blocks'] = 180 if i < 24 else 200 + i - 24
        if mutate: mutate(fixture)
        self.workflow.prepare(fixture.write(), fixture.bundle)
        return fixture, self.workflow.analyze(fixture.bundle)

    def days(self, analysis):
        return {f['values']['day']: f for f in analysis['facts'] if f['kind'] == 'resource_calendar_day'}

    def test_same_count_midnight_members_and_new_table_use_one_resource_day(self):
        fixture, analysis = self.fixture(); days = self.days(analysis)
        old = next(f for f in analysis['facts'] if f['kind'] == 'resource_daily' and f['time_window']['start'].startswith('2041-06-10'))
        day = days['2041-06-10']; v = day['values']
        self.assertEqual((old['values']['observed_rows'], v['observed_rows']), (24, 24))
        self.assertEqual((old['values']['median'], v['median']), (211.5, 210.5))
        _, tables = self.workflow.load_bundle(fixture.bundle)
        ids = set(analysis['source_refs'][day['source_refs'][0]]['row_ids'])
        self.assertEqual(ids, {r['row_id'] for r in tables['country'][23:47]})
        old_ids = set(analysis['source_refs'][old['source_refs'][0]]['row_ids'])
        self.assertEqual(old_ids - ids, {tables['country'][47]['row_id']})
        self.assertEqual(ids - old_ids, {tables['country'][23]['row_id']})
        self.assertEqual([days[d]['values']['observed_rows'] for d in sorted(days)], [23, 24, 1])
        table = self.assembly.evidence_table('resource_days', analysis)
        self.assertEqual(set(table['fact_ids']), {f['id'] for f in days.values()})
        self.assertEqual(table['rows'][1][2], '210.5')
        aliases = self.assembly.fact_aliases(analysis)
        self.assertEqual(aliases['day.2041-06-10'], old['id'])
        self.assertEqual(aliases['resource_day.2041-06-10'], day['id'])
        options = self.assembly.authoring_options(analysis)
        self.assertIn(old['id'], {f['id'] for f in options['fact_index']})
        self.assertIn('(start,end]', next(f for f in options['fact_index'] if f['id'] == old['id'])['reading_note'])
        self.assertNotIn('day.2041-06-10', next(q for q in options['questions'] if q['question_id'] == 'q_resource')['fact_aliases'])
        extrema = next(f for f in analysis['facts'] if f['kind'] == 'resource_extrema')['values']
        self.assertEqual((extrema['reference_median'], extrema['minimum_drop_fraction']), (180, 0))
        self.assembly.audit_bound_sources(analysis)

    def test_partial_edge_days_preserve_known_zero_and_unknown(self):
        def mutate(fixture):
            fixture.country[0]['ipv4_24_blocks'] = 0
            fixture.country[-1]['ipv4_24_blocks'] = ''
        _, analysis = self.fixture(mutate); days = self.days(analysis)
        first = days['2041-06-09']['values']; last = days['2041-06-11']['values']
        self.assertEqual((first['observed_rows'], first['known_values'], first['minimum']), (23, 23, 0))
        self.assertEqual((last['observed_rows'], last['known_values'], last['missing_values']), (1, 0, 1))
        self.assertIsNone(last['median']); self.assertIsNone(last['last_observation']['value'])
        table = self.assembly.evidence_table('resource_days', analysis)
        self.assertEqual(table['rows'][0][1], '0'); self.assertEqual(table['rows'][-1][2], 'Unknown')
        self.assertIn('2041-06-11 00:00', table['rows'][-1][-1])
        self.assembly.audit_bound_sources(analysis)

    def test_day_binding_rejects_equal_count_row_swap_and_source_hash_drift(self):
        fixture, analysis = self.fixture(); bad = copy.deepcopy(analysis)
        day = self.days(bad)['2041-06-10']
        old = next(f for f in bad['facts'] if f['kind'] == 'resource_daily' and f['time_window']['start'].startswith('2041-06-10'))
        # 连同分布和 observation 都改成另一套合法行；仍须因成员集合不符而失败。
        day['source_refs'] = old['source_refs']
        _, tables = self.workflow.load_bundle(fixture.bundle)
        day['values'].update(self.workflow.bound_distribution(tables['country'][24:48]))
        with self.assertRaisesRegex(self.assembly.Invalid, '完整原行集合'):
            self.assembly.audit_bound_sources(bad)
        path = fixture.bundle / 'country.json'; path.write_bytes(path.read_bytes() + b'\n')
        with self.assertRaisesRegex(self.assembly.Invalid, '哈希'):
            self.assembly.audit_bound_sources(analysis)

    def test_author_init_readable_guide_orders_points_and_keeps_original_bindings(self):
        def mutate(fixture):
            for row, value in zip(fixture.country[24:], [80, 310, 120] + [120] * 21): row['ipv4_24_blocks'] = value
            fixture.config['parameters']['max_candidates'] = 3
        fixture, analysis = self.fixture(mutate)
        change = next(f for f in analysis['facts'] if f['kind'] == 'resource_adjacent_changes')
        self.assertEqual([x['delta'] for x in change['values']['observed_changes']], [230, -190, -100])
        unchanged = copy.deepcopy(analysis)
        folder = fixture.root / 'analysis'; self.workflow.persist_result(folder, 'analysis.json', copy.deepcopy(analysis))
        draft = fixture.root / 'draft'
        self.assertEqual(self.assembly.main(['author-init', '--analysis', str(folder / 'analysis.json'), '--out', str(draft)]), 0)
        guide = (draft / '事实导读.md').read_text()
        self.assertLess(guide.index('原索引 `2`'), guide.index('原索引 `0`'))
        self.assertLess(guide.index('原索引 `0`'), guide.index('原索引 `1`'))
        fs = {f['id']: f for f in analysis['facts']}; aliases = self.assembly.fact_aliases(analysis)
        for i, pair in enumerate(change['values']['observed_changes']):
            for side in ('before', 'after'):
                template = '{{changes#/values/observed_changes/' + str(i) + '/' + side + '|observation_prose}}'
                value, _ = self.assembly.expand_template(template, fs, aliases, strict_observations=True)
                self.assertIn(template, guide); self.assertIn(value, guide); self.assertIn(pair[side]['row_id'], guide)
        self.assertIn(fixture.config['prefix_snapshots']['capture_scope'], guide)
        self.assertIn('manifest.prefix_snapshots.capture_scope', guide)
        self.assertEqual(analysis, unchanged)

    def test_old_plan_and_daily_values_remain_readable_without_new_cards(self):
        fixture, analysis = self.fixture(); legacy = copy.deepcopy(analysis)
        legacy['facts'] = [f for f in legacy['facts'] if f['kind'] != 'resource_calendar_day']
        old_facts = copy.deepcopy(legacy['facts'])
        legacy_table = self.assembly.evidence_table('resource_days', legacy)
        self.assertEqual(legacy_table['rows'], self.assembly.evidence_table('resource_days', analysis)['rows'])
        self.assertEqual(legacy_table['captions'], self.assembly.evidence_table('resource_days', analysis)['captions'])
        plan = ReportBindingRegressionTests.author_plan(self, legacy)
        plan['sections'][0]['blocks'] = [dict(type='paragraph', template='来源日中位数为{{day.2041-06-10#/values/median|number}}。'), dict(type='table', table='resource_days')]
        self.assembly.render(legacy, 'sha', plan, fixture.root / 'legacy_report')
        body = (fixture.root / 'legacy_report/report.md').read_text().split('## 方法与证据附录')[0]
        self.assertIn('来源日中位数为211.5', body)
        self.assertEqual(legacy['facts'], old_facts)
        # 新稿的段落和表取同一张日卡；旧事实仍可在附录保留，不能充当新表供数来源。
        new_plan = ReportBindingRegressionTests.author_plan(self, analysis)
        new_plan['sections'][0]['blocks'] = [dict(type='paragraph', template='资源日期中位数为{{resource_day.2041-06-10#/values/median|number}}。'), dict(type='table', table='resource_days')]
        result = self.assembly.validate(analysis, 'sha', new_plan)
        self.assertIn('210.5', result['rendered_sections'][0]['blocks'][0]['text'])
        self.assertFalse({f['id'] for f in old_facts if f['kind'] == 'resource_daily'} & set(result['body_fact_ids']))


class DraftImportAndSourceNoteTests(unittest.TestCase):
    """只用合成文字和来源检查逐段保留；文本对照不冒充语义验收。"""

    @classmethod
    def setUpClass(cls):
        cls.workflow = load_module('bgp_report_workflow')
        cls.assembly = load_module('bgp_report_assembly')

    fixture = TwoWindowComparisonTests.fixture
    compare = TwoWindowComparisonTests.compare

    def draft(self, root, text):
        path = root / '自然草稿.md'
        path.write_text(text, encoding='utf-8')
        return path

    def test_heading_paragraph_order_lines_and_initial_unbound_text_are_preserved(self):
        fixture = self.fixture(); analysis = self.compare(fixture, metric='resource')
        text = '\n# 合成事件观察\n\n开篇保留中文。\n仍属于同一个段落。\n\n\n## 先后过程\n\n先看 AS65321 的观察。\n\n再看 77 个地址块。\n\n## 解释范围\n\n尚不能推断窗口外状态。\n'
        path = self.draft(fixture.root, text)
        plan = self.assembly.import_author_draft(analysis, 'sha', path)
        again = self.assembly.import_author_draft(analysis, 'sha', path)
        self.assertEqual(plan, again)
        self.assertEqual(plan['title'], '合成事件观察')
        self.assertEqual([s['title'] for s in plan['sections']], ['', '先后过程', '解释范围'])
        self.assertTrue(plan['sections'][0]['headingless'])
        blocks = [b for s in plan['sections'] for b in s['blocks']]
        self.assertEqual([b['template'] for b in blocks], ['开篇保留中文。\n仍属于同一个段落。', '先看 AS65321 的观察。', '再看 77 个地址块。', '尚不能推断窗口外状态。'])
        self.assertEqual([b['source_lines'] for b in blocks], [[4, 5], [10, 10], [12, 12], [16, 16]])
        self.assertEqual([b['id'] for b in blocks], ['draft_p_00004', 'draft_p_00010', 'draft_p_00012', 'draft_p_00016'])
        self.assertEqual(plan['draft_source']['sha256'], hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertEqual(plan['draft_source']['paragraph_count'], 4)
        with self.assertRaisesRegex(self.assembly.Invalid, 'draft_p_00010.*AS65321'):
            self.assembly.validate(analysis, 'sha', plan)
        # 没有开篇段时，首个明确章标题直接成为首节，不添加空段或猜测标题。
        path.write_text('# 标题\n\n## 小节\n正文。\n', encoding='utf-8')
        direct = self.assembly.read_natural_draft(path)
        self.assertEqual(len(direct['sections']), 1)
        self.assertNotIn('headingless', direct['sections'][0])

    def test_unsupported_markdown_and_ambiguous_headings_are_rejected_without_dropping_text(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cases = ['### 深层标题', '- 列表项', '1. 列表项', '> 引用', '| 列 | 值 |',
                     '```python', '    缩进代码', '---', '正文有 **强调**。', '正文有 `代码`。',
                     '正文有 [链接](https://example.invalid)。', '<div>原文</div>', '正文  ',
                     '--- | ---', '==', '<!-- 隐藏内容 -->']
            for unsupported in cases:
                with self.subTest(markdown=unsupported):
                    path = self.draft(root, '# 标题\n\n正文。\n\n' + unsupported + '\n')
                    before = path.read_bytes()
                    with self.assertRaisesRegex(self.assembly.Invalid, '第 5 行'):
                        self.assembly.read_natural_draft(path)
                    self.assertEqual(path.read_bytes(), before)
            for text in ('没有明确标题。\n', '## 只有章节\n正文。\n', '# 主标题\n# 第二主标题\n正文。\n',
                         '# 标题\n## 空章节\n## 后一节\n正文。\n', '# 空标题稿\n'):
                with self.subTest(text=text), self.assertRaises(self.assembly.Invalid):
                    self.assembly.read_natural_draft(self.draft(root, text))

    def test_digit_error_identifies_block_and_collector_binding_keeps_observation_checks(self):
        fixture = self.fixture(lambda f: f.config['scope'].update(collector='RRC87'))
        analysis = self.workflow.analyze(fixture.bundle)
        analysis['facts'] = [f for f in analysis['facts'] if f['kind'] in ('scope_audit', 'resource_extrema')]
        analysis['questions'] = [q for q in analysis['questions'] if q['id'] in ('q_scope', 'q_resource')]
        analysis['unsupported_questions'] = []
        path = self.draft(fixture.root, '# 合成观察\n\nRRC87 的单采集器观察。\n\n## 资源\n\n最低记录为 9000。\n')
        plan = self.assembly.import_author_draft(analysis, 'sha', path)
        with self.assertRaisesRegex(self.assembly.Invalid, r'draft_p_00003.*RRC87.*scope#/values/collector'):
            self.assembly.validate(analysis, 'sha', plan)
        plan['sections'][0]['blocks'][0]['template'] = '{{scope#/values/collector}} 的单采集器观察。'
        with self.assertRaisesRegex(self.assembly.Invalid, 'draft_p_00007.*9000'):
            self.assembly.validate(analysis, 'sha', plan)
        block = plan['sections'][1]['blocks'][0]
        block['template'] = '最低记录为{{resources#/values/minimum_observation|observation_prose}}。'
        result = self.assembly.validate(analysis, 'sha', plan)
        self.assertEqual(result['rendered_sections'][0]['blocks'][0]['text'], 'RRC87 的单采集器观察。')
        self.assertIn('9,000 个 IPv4 /24 地址块（2037-11-17 01:00 UTC）', result['rendered_sections'][1]['blocks'][0]['text'])
        block['template'] = '最低记录为{{resources#/values/minimum_observation/value|number}}。'
        with self.assertRaisesRegex(self.assembly.Invalid, 'draft_p_00007.*完整 observation'):
            self.assembly.validate(analysis, 'sha', plan)
        block['template'] = '最低记录为{{resources#/values/minimum_observation|observation_prose}}。'
        damaged = copy.deepcopy(analysis)
        next(f for f in damaged['facts'] if f['kind'] == 'resource_extrema')['values']['minimum_observation']['value'] = 9001
        with self.assertRaises(self.assembly.Invalid):
            self.assembly.validate(damaged, 'sha', plan)

    def test_changed_draft_hash_rejects_validation_even_when_plan_text_was_bound(self):
        fixture = self.fixture(); analysis = self.compare(fixture, metric='resource')
        path = self.draft(fixture.root, '# 合成稿\n\n## 比较\n末条记录为 77。\n')
        plan = self.assembly.import_author_draft(analysis, 'sha', path)
        plan['sections'][0]['blocks'][0]['template'] = '{{compare.AS65321.resource.1#/values/comparison/last_observation|observation_prose}}'
        self.assembly.validate(analysis, 'sha', plan)
        path.write_text(path.read_text().replace('77', '78'))
        with self.assertRaisesRegex(self.assembly.Invalid, '自然草稿摘要'):
            self.assembly.validate(analysis, 'sha', plan)

    def test_render_compares_actual_text_and_distinguishes_table_replacement_missing_and_added(self):
        fixture = self.fixture(lambda f: f.config['scope'].update(collector='RRC87'))
        analysis = self.compare(fixture, metric='resource')
        text = '# 合成草稿\n\nRRC87 解释保留。\n\n## 资源样本\n\n末条可见资源为 77。\n\n这段后来合并。\n\n这一段改为表格。\n\n这一段换一种表达。\n'
        path = self.draft(fixture.root, text)
        plan = self.assembly.import_author_draft(analysis, 'sha', path)
        # 模板改变但展开后原文相同，必须按实际文本记为相同，不能按插值有无判断改写。
        plan['sections'][0]['blocks'][0]['template'] = '{{compare.AS65321.resource.1#/population/collector}} 解释保留。'
        blocks = plan['sections'][1]['blocks']
        blocks[0]['template'] = '末条可见资源为{{compare.AS65321.resource.1#/values/comparison/last_observation|observation_prose}}。'
        blocks.pop(1)
        blocks[1] = dict(id=blocks[1]['id'], type='table', table='window_resources')
        blocks[2]['template'] = '现有记录只支持所选窗口的判断。'
        blocks.append(dict(id='added_explanation', type='paragraph', template='新增说明保留解释边界。'))
        before_analysis = copy.deepcopy(analysis)
        out = fixture.root / 'rendered'
        receipt = self.assembly.render(analysis, 'sha', plan, out)
        comparison = json.loads((out / 'draft_comparison.json').read_text())
        content = json.loads((out / 'document_content.json').read_text())
        self.assertEqual(comparison['counts'], dict(same_text=1, rewritten=2, missing=2))
        self.assertEqual([(r['id'], r['status']) for r in comparison['paragraphs']],
                         [('draft_p_00003', 'same_text'), ('draft_p_00007', 'rewritten'), ('draft_p_00009', 'missing'), ('draft_p_00011', 'missing'), ('draft_p_00013', 'rewritten')])
        self.assertEqual(comparison['paragraphs'][3]['final_block_type'], 'table')
        self.assertIsNone(comparison['paragraphs'][2]['final_block_type'])
        self.assertEqual([r['id'] for r in comparison['added_paragraphs']], ['added_explanation'])
        rendered = {b['id']: b for s in content['sections'] for b in s['blocks']}
        for row in comparison['paragraphs']:
            if row['final_text'] is not None:
                self.assertEqual(row['final_text'], rendered[row['id']]['text'])
        self.assertEqual(comparison['rendered_document']['sha256'], hashlib.sha256((out / 'document_content.json').read_bytes()).hexdigest())
        self.assertEqual(comparison['plan_content_sha256'], receipt['plan_content_sha256'])
        self.assertEqual(comparison['source'], plan['draft_source'])
        for filename in ('draft_comparison.json', '草稿逐段对照.md'):
            self.assertEqual(receipt['files'][filename]['sha256'], hashlib.sha256((out / filename).read_bytes()).hexdigest())
        report = (out / 'report.md').read_text()
        self.assertLess(report.index('解释保留。'), report.index('## 资源样本'))
        self.assertNotIn('<h2></h2>', (out / 'report.html').read_text())
        self.assertIn('这段后来合并。', (out / '草稿逐段对照.md').read_text())
        self.assertEqual(receipt['status'], 'structural_pass_semantics_unreviewed')
        self.assertEqual(analysis, before_analysis)

    def test_named_prefix_source_notes_stay_next_to_table_without_changing_facts_or_legacy_rows(self):
        fixture = self.fixture(lambda f: f.config['prefix_snapshots'].update(capture_scope='合成规则乙记录后的有限集合，未声明进一步保存谓词。'))
        manifest_path = fixture.bundle / 'manifest.json'
        manifest = json.loads(manifest_path.read_text())
        manifest['adapter_metadata']['prefix_basis'] = '合成全量起源基线，按测试名单纳入。'
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False))
        analysis = self.workflow.analyze(fixture.bundle)
        for fact in analysis['facts']:
            fact['limitations'].insert(0, '这是故意打乱位置的限制，不是前缀来源条件。')
        unchanged = copy.deepcopy(analysis)
        table = self.assembly.evidence_table('prefix_pairs', analysis)
        expected = {'manifest.adapter_metadata.prefix_basis': manifest['adapter_metadata']['prefix_basis'],
                    'manifest.prefix_snapshots.capture_scope': manifest['prefix_snapshots']['capture_scope']}
        self.assertEqual({n['field']: n['text'] for n in table['source_conditions']}, expected)
        self.assertEqual({n['manifest_sha256'] for n in table['source_conditions']}, {analysis['input']['hashes']['manifest']})
        legacy = copy.deepcopy(analysis); legacy.pop('input_bundle')
        old_table = self.assembly.evidence_table('prefix_pairs', legacy)
        for key in ('rows', 'headers', 'fact_ids', 'answers'):
            self.assertEqual(table[key], old_table[key])
        self.assertEqual(table['captions'][:1], old_table['captions'])
        self.assertEqual(len(table['captions']), len(old_table['captions']) + 2)
        plan = ReportBindingRegressionTests.author_plan(self, analysis)
        out = fixture.root / 'prefix_report'
        self.assembly.render(analysis, 'sha', plan, out)
        body = (out / 'report.md').read_text().split('## 方法与证据附录')[0]
        for value in expected.values():
            self.assertIn(value, body)
        self.assertNotIn('故意打乱位置', body)
        self.assertFalse((out / 'draft_comparison.json').exists())
        self.assertNotIn('draft_source', json.loads((out / 'assembly_receipt.json').read_text()))
        self.assertEqual(analysis, unchanged)
        manifest['prefix_snapshots']['capture_scope'] = '漂移的说明'
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False))
        with self.assertRaisesRegex(self.assembly.Invalid, '清单哈希已变化'):
            self.assembly.evidence_table('prefix_pairs', analysis)


if __name__ == "__main__":
    unittest.main()
