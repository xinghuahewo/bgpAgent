"""只用合成小表检验分母解释和公开两窗交付入口。"""
from __future__ import annotations

import copy
import csv
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import bgp_report_assembly as assembly
import bgp_report_series as series
import bgp_report_workflow as workflow
from test_bgp_report_workflow import SyntheticBundle, stamp

FONT = Path('/System/Library/Fonts/Supplemental/Arial Unicode.ttf')
CAN_RENDER = bool(importlib.util.find_spec('reportlab') and importlib.util.find_spec('pypdfium2') and FONT.exists())


def five_minute_fixture(root):
    # 两个对象使用不同量级；窗外端点、缺测和零故意不同，资源比活动起点晚五分钟。
    data = SyntheticBundle(root)
    start = datetime(2049, 7, 11, tzinfo=timezone.utc)
    for rows, scale in ((data.country, 100), (data.asn, 1)):
        for i, row in enumerate(rows):
            at = start + timedelta(minutes=5 * i)
            row.update(activity_start_utc=stamp(at), activity_end_exclusive_utc=stamp(at + timedelta(minutes=5)),
                       resource_at_utc=stamp(at + timedelta(minutes=5)), utc_source_day=at.date().isoformat(),
                       ipv4_24_blocks=scale * {0: 999, 1: 11, 2: 0, 3: 37, 6: 5, 7: 8, 8: 41}.get(i, 2),
                       announce=scale * {0: 999, 1: 2, 2: 0, 3: 7, 6: 1, 7: 4, 8: 17}.get(i, 3))
        rows[7]['ipv4_24_blocks'] = ''
        rows[7]['announce'] = ''
    data.config['scope'].update(start=stamp(start), end=stamp(start + timedelta(hours=4)), event_date='2049-07-11')
    data.config['parameters']['cadence_seconds'] = 300
    data.config['prefix_snapshots'].update(baseline=stamp(start), before=stamp(start + timedelta(hours=1)),
                                         after=stamp(start + timedelta(hours=2)))
    workflow.prepare(data.write(), data.bundle)
    return data


class PrefixExplanationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.data = SyntheticBundle(self.root)
        workflow.prepare(self.data.write(), self.data.bundle)
        self.analysis = workflow.analyze(self.data.bundle)
        self.fact = next(f for f in self.analysis['facts'] if f['kind'] == 'prefix_transitions')

    def test_named_denominators_preserve_ties_and_separate_changed_subset(self):
        values = self.fact['values']
        groups = values['category_comparisons']
        self.assertEqual(groups['fixed_population']['denominator'], 8)
        self.assertEqual(groups['known_pairs']['denominator'], 6)
        self.assertEqual(groups['known_pairs']['largest_categories'], ['R_to_R', 'L_to_R'])
        self.assertEqual(groups['known_pairs']['largest_relation'], 'tied_largest')
        self.assertEqual(groups['known_pairs']['fractions']['R_to_R'], 2 / 6)
        changed = groups['changed_known_pairs']
        self.assertEqual(changed['denominator'], 3)
        self.assertEqual(changed['categories'], {'L_to_R': 2, 'R_to_L': 1})
        self.assertEqual(changed['largest_categories'], ['L_to_R'])
        self.assertEqual(changed['largest_fraction'], 2 / 3)
        self.assertEqual(values['comparison_basis']['baseline_at'], '2032-05-01T00:00:00Z')
        self.assertEqual(values['comparison_basis']['before_at'], '2032-05-02T00:00:00Z')
        self.assertEqual(values['comparison_basis']['after_at'], '2032-05-03T00:00:00Z')

    def test_basis_and_largest_relation_are_readable_bound_and_checked(self):
        values = self.fact['values']
        guide = assembly.author_reading_guide(self.analysis)
        self.assertIn('并列最大', guide)
        self.assertIn('固定对象集合', guide)
        self.assertIn('发生 R/L 状态改变', guide)
        text = assembly.formatted(values['comparison_basis'], 'prefix_basis')
        self.assertIn('2032-05-01', text); self.assertIn('2032-05-02', text); self.assertIn('2032-05-03', text)
        self.assertIn('固定对象集合', text); self.assertIn('实际状态配对', text)
        _, facts, _ = assembly.analyze_contract(self.analysis)
        bound, used = assembly.expand_template('{{objects#/values/comparison_basis|prefix_basis}}；'
                                               '{{objects#/values/category_comparisons/known_pairs|category_comparison}}。',
                                               facts, assembly.fact_aliases(self.analysis), strict_observations=True)
        self.assertIn('并列最大类别为R→R、L→R', bound)
        self.assertEqual(used, {self.fact['id']})
        for field in ('comparison_basis', 'category_comparisons'):
            bad = copy.deepcopy(self.analysis)
            f = next(f for f in bad['facts'] if f['id'] == self.fact['id'])
            if field == 'comparison_basis': f['values'][field]['before_at'] = values[field]['baseline_at']
            else: f['values'][field]['known_pairs']['largest_categories'] = ['R_to_L']
            with self.assertRaises(assembly.Invalid): assembly.audit_bound_sources(bad)
        legacy = copy.deepcopy(self.analysis)
        for fact in legacy['facts']:
            fact['values'].pop('comparison_basis', None); fact['values'].pop('category_comparisons', None)
        assembly.analyze_contract(legacy); assembly.audit_bound_sources(legacy)

    def test_empty_changed_subset_has_no_largest_or_percentage(self):
        for row in self.data.prefixes:
            if row['followup_capture_includes_prefix']: row['s2_status'] = row['s1_status']
        self.data.bundle = self.root / 'unchanged'
        workflow.prepare(self.data.write(), self.data.bundle)
        analysis = workflow.analyze(self.data.bundle)
        f = next(f for f in analysis['facts'] if f['kind'] == 'prefix_transitions')
        changed = f['values']['category_comparisons']['changed_known_pairs']
        self.assertEqual(changed['denominator'], 0)
        self.assertEqual(changed['largest_categories'], [])
        self.assertIsNone(changed['largest_fraction'])
        self.assertEqual(changed['largest_relation'], 'empty_population')


class WindowDeliveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); self.data = five_minute_fixture(self.root)

    def argv(self, out):
        return [sys.executable, '-B', str(HERE / 'bgp_report_series.py'), 'deliver-windows', '--bundle', str(self.data.bundle),
                '--asns', '65001', '--reference-start', '2049-07-11T00:05:00Z', '--reference-end', '2049-07-11T00:20:00Z',
                '--start', '2049-07-11T00:30:00Z', '--end', '2049-07-11T00:45:00Z', '--reason', '合成边界核对',
                '--plot-python', sys.executable, '--font', str(FONT), '--out', str(out)]

    def deliver(self, out, plot_python=None):
        return series.deliver_windows(self.data.bundle, [65001], '2049-07-11T00:05:00Z', '2049-07-11T00:20:00Z',
                                      '2049-07-11T00:30:00Z', '2049-07-11T00:45:00Z', '合成入口核对', out,
                                      plot_python=plot_python or sys.executable, font=FONT)

    def test_all_unknown_is_a_recorded_omission_without_a_zero_graph(self):
        for row in self.data.country + self.data.asn:
            row.update(ipv4_24_blocks='', announce='', withdraw='')
        self.data.bundle = self.root / 'unknown_bundle'
        workflow.prepare(self.data.write(), self.data.bundle)
        out = self.root / 'unknown_delivery'; receipt = self.deliver(out)
        self.assertEqual(len(receipt['omissions']), 6)
        self.assertEqual(receipt['commands'], [])
        self.assertEqual(json.loads((out / 'charts.json').read_text())['charts'], [])
        self.assertEqual(list(out.glob('*.png')), [])
        analysis, _ = assembly.load_analysis(out / 'comparison.json')
        self.assertTrue(all(f['values']['comparable_summary']['status'] == 'incomplete_window' for f in analysis['facts']))

    def test_process_failure_preserves_facts_logs_and_incomplete_receipt(self):
        out = self.root / 'failed_delivery'
        with self.assertRaises(OSError): self.deliver(out, plot_python=str(self.root / 'missing_python'))
        receipt = json.loads((out / 'delivery_receipt.json').read_text())
        self.assertEqual(receipt['status'], 'generation_incomplete')
        self.assertEqual(receipt['commands'][0]['failure'], 'FileNotFoundError')
        self.assertTrue(Path(receipt['commands'][0]['stderr']).read_text())
        self.assertTrue((out / 'comparison.json').is_file())
        self.assertFalse((out / 'charts.json').exists())

    @unittest.skipUnless(CAN_RENDER, '需要已有文档 Python 和中文字体')
    def test_public_command_binds_country_and_as_facts_to_actual_graphs(self):
        out = self.root / 'delivery'
        result = subprocess.run(self.argv(out), text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        analysis, sha = assembly.load_analysis(out / 'comparison.json')
        self.assertEqual(len(analysis['facts']), 6)
        charts = assembly.load_charts(out / 'charts.json', analysis, sha)
        self.assertEqual(len(charts), 6)
        facts = {f['id']: f for f in analysis['facts']}
        for chart in charts:
            fact = facts[chart['fact_id']]
            contract_path = out / chart['source_contract']
            contract = json.loads(contract_path.read_text())
            check = series.verify_plot(contract_path, contract['plot']['receipt'])
            self.assertEqual(len(check['artifacts']), 2)
            with Path(contract['csv']['path']).open() as stream: rows = list(csv.DictReader(stream))
            scale = 100 if fact['population']['series'] == 'country' else 1
            if fact['metric'] == 'resource':
                self.assertEqual(rows[0]['plot_at'], '2049-07-11T00:10:00Z')
                self.assertEqual(rows[-1]['plot_at'], '2049-07-11T00:45:00Z')
                self.assertEqual(fact['values']['sample_reference_median'], 11 * scale)
            else:
                self.assertEqual(rows[0]['plot_at'], '2049-07-11T00:05:00Z')
                self.assertEqual(rows[-1]['plot_at'], '2049-07-11T00:40:00Z')
                if fact['metric'] == 'announce':
                    self.assertEqual(fact['values']['reference']['complete_window_total'], 9 * scale)
                    self.assertEqual(fact['values']['comparison']['known_sample_sum'], 18 * scale)
                    self.assertIsNone(fact['values']['comparison']['complete_window_total'])
            self.assertTrue(all(r['at'] != r['activity_start'] for r in rows))
            self.assertEqual(set(contract['selected_row_ids']), {r['row_id'] for r in rows})
        receipt = json.loads((out / 'delivery_receipt.json').read_text())
        self.assertEqual(receipt['status'], 'delivered_visual_review_pending')
        self.assertEqual(len(receipt['plots']), 6)
        self.assertEqual(len(receipt['commands']), 6)
        chart = charts[0]; contract = json.loads((out / chart['source_contract']).read_text())
        # 相同字节的副本只改变来源身份；不把这一拒绝报告成数值错误。
        original_receipt = Path(contract['plot']['receipt']); original = json.loads(original_receipt.read_text())
        copied_csv = self.root / 'same_bytes.csv'; copied_csv.write_bytes(Path(contract['csv']['path']).read_bytes())
        changed = copy.deepcopy(original); changed['input']['path'] = str(copied_csv)
        original_receipt.write_text(json.dumps(changed))
        with self.assertRaisesRegex(series.Invalid, '输入路径'):
            series.verify_plot(out / chart['source_contract'], original_receipt)
        original_receipt.write_text(json.dumps(original))
        copied_receipt = original_receipt.with_name('other_receipt.json'); copied_receipt.write_bytes(original_receipt.read_bytes())
        with self.assertRaisesRegex(series.Invalid, '回执路径'):
            series.verify_plot(out / chart['source_contract'], copied_receipt)
        delivered_png = out / chart['png']; raw = delivered_png.read_bytes(); delivered_png.unlink()
        with self.assertRaisesRegex(assembly.Invalid, 'PNG'):
            assembly.load_charts(out / 'charts.json', analysis, sha)
        delivered_png.write_bytes(raw + b'changed')
        with self.assertRaisesRegex(assembly.Invalid, 'PNG'):
            assembly.load_charts(out / 'charts.json', analysis, sha)
        delivered_png.write_bytes(raw)
        png = Path(contract['plot']['receipt']).with_suffix('.png')
        png.write_bytes(png.read_bytes() + b'changed')
        with self.assertRaisesRegex(series.Invalid, '图件'):
            series.verify_plot(out / chart['source_contract'], contract['plot']['receipt'])


if __name__ == '__main__':
    unittest.main()
