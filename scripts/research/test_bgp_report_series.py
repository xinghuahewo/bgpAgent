"""只用合成数据核对事实到图的原始行集合，特别检查点数相同的边界错换。"""
from __future__ import annotations

import copy
import csv
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from datetime import datetime, timedelta, timezone

HERE=Path(__file__).resolve().parent
HELPERS=HERE.parents[1]/'skills/bgp-event-report/scripts'
sys.path.insert(0,str(HERE));sys.path.insert(0,str(HELPERS))
import bgp_report_series as export
import bgp_report_workflow as workflow
import plot_timeline as timeline
import summarize_timeseries as summarize
from test_bgp_report_workflow import SyntheticBundle, stamp


def fixture(root):
    # 故意令窗外前一条和窗末条数值不同；错误使用 at 筛活动时，行数仍然相等。
    data=SyntheticBundle(root);start=datetime(2053,4,16,tzinfo=timezone.utc)
    for source in (data.country,data.asn):
        for index,row in enumerate(source):
            at=start+timedelta(hours=index)
            row.update(activity_start_utc=stamp(at),activity_end_exclusive_utc=stamp(at+timedelta(hours=1)),
                       resource_at_utc=stamp(at+timedelta(hours=1)),utc_source_day=at.date().isoformat(),
                       segment='alpha' if index<3 else 'beta' if index<6 else 'gamma',ipv4_24_blocks=9000)
            if source is data.asn:
                row.update(asn=65411,ipv4_24_blocks={0:8888,1:120,2:'',3:245,5:7777,6:0,7:309,8:601}.get(index,400),
                           announce={0:901,1:11,2:0,3:73,5:777,6:'',7:29,8:101}.get(index,3))
    for rows in (data.prefixes,data.metadata):
        for row in rows:
            if row['asn']==65001:row['asn']=65411
    data.config['scope'].update(start=stamp(start),end=stamp(start+timedelta(days=2)),event_date='2053-04-17')
    data.config['prefix_snapshots'].update(baseline=stamp(start),before=stamp(start+timedelta(days=1)),after=stamp(start+timedelta(days=2)))
    workflow.prepare(data.write(),data.bundle)
    return data


class BoundSeriesTests(unittest.TestCase):
    def setUp(self):
        self.temporary=tempfile.TemporaryDirectory();self.addCleanup(self.temporary.cleanup)
        self.root=Path(self.temporary.name);self.data=fixture(self.root)

    def analysis(self,start='2053-04-16T06:00:00Z',end='2053-04-16T09:00:00Z',reference_start='2053-04-16T01:00:00Z'):
        value=workflow.compare_windows(self.data.bundle,'asn',reference_start,'2053-04-16T04:00:00Z',start,end,
                                        asn=65411,reason='合成两窗保留原始区间')
        target=self.root/('analysis_'+str(len(list(self.root.glob('analysis_*')))))
        workflow.persist_result(target,'compare_windows.json',value)
        return target/'compare_windows.json'

    def generate(self,metric='announce',**kwargs):
        analysis=self.analysis(**kwargs);out=self.root/('export_'+metric)
        contract=export.export_series(analysis,'compare.AS65411.'+metric+'.1',out)
        with (out/'series.csv').open() as stream:rows=list(csv.DictReader(stream))
        return analysis,out,contract,rows

    def test_activity_uses_exact_source_rows_and_start_not_equal_count_end_mask(self):
        _,_,contract,rows=self.generate()
        raw=json.loads((self.data.bundle/'asn.json').read_text())
        expected=[raw[i]['row_id'] for i in (1,2,3,6,7,8)]
        self.assertEqual([r['row_id'] for r in rows],expected)
        self.assertEqual([r['plot_at'] for r in rows],[f'2053-04-16T{h:02}:00:00Z' for h in (1,2,3,6,7,8)])
        self.assertEqual([r['value'] for r in rows],['11','0','73','','29','101'])
        self.assertEqual([r['at'] for r in rows],[f'2053-04-16T{h:02}:00:00Z' for h in (2,3,4,7,8,9)])
        wrong=[r for r in raw if '2053-04-16T01:00:00Z'<=r['at']<'2053-04-16T04:00:00Z']
        self.assertEqual(len(wrong),3)
        self.assertNotEqual({r['row_id'] for r in wrong},set(expected[:3]))
        self.assertEqual(sum(r['announce'] for r in wrong),912)
        self.assertEqual(sum(int(r['value']) for r in rows[:3]),84)
        self.assertEqual(contract['selected_row_ids'],expected)
        self.assertEqual([r['segment'] for r in rows],['alpha','alpha','beta','gamma','gamma','gamma'])
        self.assertEqual([r['window_membership'] for r in rows],['reference']*3+['comparison']*3)

    def test_resource_right_endpoint_unknown_zero_and_display_gap_are_preserved(self):
        _,out,contract,rows=self.generate('resource')
        self.assertEqual(rows[-1]['plot_at'],'2053-04-16T09:00:00Z');self.assertEqual(rows[-1]['value'],'601')
        self.assertEqual([r['value'] for r in rows],['120','','245','0','309','601'])
        argv=contract['plot']['argv'];self.assertNotIn('--start',argv);self.assertNotIn('--end',argv)
        self.assertEqual(contract['display_range'],dict(start='2053-04-16T01:00:00Z',end='2053-04-16T09:00:00Z'))
        loaded,_=summarize.read_series(out/'series.csv','plot_at','value','segment','row_id')
        runs,_=timeline.observed_runs(loaded,3600)
        self.assertEqual([len(run) for run in runs],[1,1,3])
        self.assertEqual(runs[-1][0][1],0)
        args=SimpleNamespace(start=None,end=None,display_start=contract['display_range']['start'],
                             display_end=contract['display_range']['end'],interval_seconds=3600)
        lo,hi=timeline.display_domain(loaded,args)
        self.assertEqual(stamp(hi),rows[-1]['plot_at'])
        args.display_end='2053-04-16T08:59:00Z'
        with self.assertRaises(ValueError):timeline.display_domain(loaded,args)

    def test_overlapping_windows_deduplicate_ids_but_keep_membership_and_utc_bounds(self):
        _,_,contract,rows=self.generate(start='2053-04-16T03:00:00Z',end='2053-04-16T06:00:00Z',
                                       reference_start='2053-04-16T03:00:00+02:00')
        raw=json.loads((self.data.bundle/'asn.json').read_text())
        self.assertEqual([r['row_id'] for r in rows],[raw[i]['row_id'] for i in range(1,6)])
        self.assertEqual(contract['overlap_row_ids'],[raw[3]['row_id']])
        self.assertEqual(rows[2]['window_membership'],'reference|comparison')
        self.assertEqual(contract['display_range']['start'],'2053-04-16T01:00:00Z')

    def test_source_drift_and_unbound_analysis_are_rejected(self):
        analysis=self.analysis();original=analysis.read_text();data=json.loads(original);data.pop('input_bundle')
        missing=analysis.parent/'unbound.json';missing.write_text(json.dumps(data))
        with self.assertRaises(export.Invalid):export.export_series(missing,'compare.AS65411.announce.1',self.root/'unbound')
        source=self.data.bundle/'asn.json';source.write_text(source.read_text()+'\n')
        with self.assertRaises(export.Invalid):export.export_series(analysis,'compare.AS65411.announce.1',self.root/'changed')

    def test_optional_original_row_ids_require_nonempty_unique_and_old_calls_keep_line_ids(self):
        path=self.root/'bad.csv'
        for ids in [('same','same'),('ok','')]:
            path.write_text('timestamp,value,row_id\n2053-04-16T01:00:00Z,0,'+ids[0]+'\n2053-04-16T02:00:00Z,2,'+ids[1]+'\n')
            with self.assertRaises(ValueError):summarize.read_series(path,row_id_column='row_id')
        loaded,_=summarize.read_series(path)
        self.assertEqual([r['row_id'] for r in loaded],['csv:2','csv:3'])
        self.assertEqual(loaded[0]['resource'],0)

    def test_verification_rejects_equal_count_wrong_ids_and_changed_csv(self):
        _,out,contract,rows=self.generate()
        receipt=dict(input=dict(path=contract['csv']['path'],sha256=contract['csv']['sha256'],time_column='plot_at',value_column='value',
                               segment_column='segment',row_id_column='row_id'),
                     selected_row_ids=contract['selected_row_ids'],known_row_ids=contract['known_row_ids'],
                     unknown_row_ids=contract['unknown_row_ids'],display_range=contract['display_range'],
                     selected_rows=6,known_points=5,unit=contract['unit_label'],interval_seconds=3600,timezone='UTC')
        # 本项只核来源行与文件身份，实际图形另由下面的真实渲染回归覆盖。
        receipt['files']=[]
        for ext,raw in (('.svg',b'<svg/>'),('.png',b'fixture-image')):
            artifact=out/('timeline'+ext);artifact.write_bytes(raw)
            receipt['files'].append(dict(path=str(artifact),sha256=export.digest(raw)))
        path=out/'timeline.json';path.write_text(json.dumps(receipt))
        self.assertEqual(export.verify_plot(out/'source_contract.json',path)['selected_rows'],6)
        bad=copy.deepcopy(receipt);bad['selected_row_ids'][0]='outside_same_count';path.write_text(json.dumps(bad))
        with self.assertRaises(export.Invalid):export.verify_plot(out/'source_contract.json',path)
        path.write_text(json.dumps(receipt));(out/'series.csv').write_text((out/'series.csv').read_text().replace(',11,',',12,',1))
        with self.assertRaises(export.Invalid):export.verify_plot(out/'source_contract.json',path)

    @unittest.skipUnless(importlib.util.find_spec('reportlab') and importlib.util.find_spec('pypdfium2') and
                         Path('/System/Library/Fonts/Supplemental/Arial Unicode.ttf').exists(),'真实渲染需要已有文档 Python 与中文字体')
    def test_changed_cadence_cannot_replace_a_real_edge_with_a_gap_edge(self):
        # 复用合成源，删除中间一条；错误双倍间隔恰好交换一条连线，ID 和连线总数仍相同。
        self.data.asn[3]['segment']='alpha';self.data.asn.pop(2)
        self.data.bundle=self.root/'cadence_bundle';workflow.prepare(self.data.write(),self.data.bundle)
        _,out,contract,_=self.generate()
        completed=subprocess.run(['sh',str(out/'plot.sh')],capture_output=True,text=True,timeout=30)
        self.assertEqual(completed.returncode,0,completed.stderr)
        correct=json.loads((out/'timeline.json').read_text())
        argv=list(contract['plot']['argv']);argv[argv.index('--interval-seconds')+1]='7200'
        argv[argv.index('--output-prefix')+1]=str(out/'wrong_cadence')
        wrong_run=subprocess.run(argv,capture_output=True,text=True,timeout=30)
        self.assertEqual(wrong_run.returncode,0,wrong_run.stderr)
        wrong=json.loads((out/'wrong_cadence.json').read_text())
        for key in ('selected_row_ids','known_row_ids','unknown_row_ids','connected_edges','runs'):
            self.assertEqual(wrong[key],correct[key])
        self.assertEqual(correct['connected_edges'],1)
        with self.assertRaisesRegex(export.Invalid,'采样间隔'):
            export.verify_plot(out/'source_contract.json',out/'wrong_cadence.json')
        contract['cadence_seconds']=7200;(out/'source_contract.json').write_text(json.dumps(contract))
        with self.assertRaisesRegex(export.Invalid,'采样间隔'):
            export.verify_plot(out/'source_contract.json',out/'wrong_cadence.json')

    @unittest.skipUnless(importlib.util.find_spec('reportlab') and importlib.util.find_spec('pypdfium2') and
                         Path('/System/Library/Fonts/Supplemental/Arial Unicode.ttf').exists(),'真实渲染需要已有文档 Python 与中文字体')
    def test_exported_command_renders_existing_helper_and_verifies_original_rows(self):
        for metric in ('resource','announce'):
            _,out,contract,rows=self.generate(metric)
            completed=subprocess.run(['sh',str(out/'plot.sh')],capture_output=True,text=True,timeout=30)
            self.assertEqual(completed.returncode,0,completed.stderr)
            receipt=json.loads((out/'timeline.json').read_text());check=json.loads((out/'plot_binding_check.json').read_text())
            self.assertEqual(set(receipt['selected_row_ids']),{r['row_id'] for r in rows})
            self.assertEqual(receipt['known_points'],5);self.assertEqual(receipt['display_range'],contract['display_range'])
            self.assertEqual(check['status'],'fact_plot_rows_match')
            self.assertEqual((out/'timeline.png').read_bytes()[:8],b'\x89PNG\r\n\x1a\n')
            self.assertIn('<svg',(out/'timeline.svg').read_text())


if __name__=='__main__':
    unittest.main()
