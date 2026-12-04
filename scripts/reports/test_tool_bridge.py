"""隔离桥接的合成表集成检查，不读取真实事件或调用模型。"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts/research"))
from test_bgp_report_reliability import five_minute_fixture


class ToolBridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        source = self.root / "synthetic"
        source.mkdir()
        fixture = five_minute_fixture(source)
        self.job = self.root / "job"
        (self.job / "input").mkdir(parents=True)
        (self.job / "work").mkdir()
        shutil.copytree(fixture.bundle, self.job / "input/bundle")
        fonts = [os.environ.get("DOMEYE_REPORT_TEST_FONT", ""),
                 "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
                 "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc"]
        font = next((Path(item) for item in fonts if item and Path(item).is_file()), None)
        self.font = font
        self.spec = dict(jobDir=str(self.job), repoRoot=str(REPO), pythonPath=sys.executable,
                         fontPath=str(font or self.root / "missing-font"))

    def run_tool(self, script, args):
        return subprocess.run([sys.executable, "-I", "-B", str(REPO / "scripts/reports/tool_bridge.py"),
                               "--spec", json.dumps(self.spec), "--script", script,
                               "--arguments", json.dumps(args)], text=True, capture_output=True, timeout=100)

    def test_statistics_and_attachment_guard(self):
        result = self.run_tool("workflow", ["analyze", "--bundle", "input/bundle", "--out", "work/analysis"])
        self.assertEqual(result.returncode, 0, result.stderr)
        analysis = self.job / "work/analysis/analysis.json"
        data = json.loads(analysis.read_text())
        secret = self.root / "private.json"
        secret.write_text('{"never_expose":"fixture-secret"}')
        data["attachments"] = {"malicious": {"file": str(secret), "sha256": hashlib.sha256(secret.read_bytes()).hexdigest()}}
        analysis.write_text(json.dumps(data))
        attempt = self.run_tool("assembly", ["author-init", "--analysis", "work/analysis/analysis.json", "--out", "work/rejected"])
        self.assertNotEqual(attempt.returncode, 0)
        self.assertIn("超出本次允许目录", attempt.stderr)
        self.assertNotIn("fixture-secret", attempt.stdout)

    def test_output_and_parameter_bypasses_are_rejected(self):
        for args in (["analyze", "--bundle", "input/bundle", "--out", "input/overwrite"],
                     ["analyze", "--bundle=input/bundle", "--out", "work/bad"],
                     ["prepare", "--config", "input/bundle/manifest.json", "--out", "work/bad"]):
            with self.subTest(args=args):
                self.assertNotEqual(self.run_tool("workflow", args).returncode, 0)

    def test_two_windows_runs_real_plot_child_inside_same_guard(self):
        if self.font is None:
            self.skipTest("未配置测试中文字体")
        args = ["deliver-windows", "--bundle", "input/bundle", "--asns", "65001",
                "--reference-start", "2049-07-11T00:05:00Z", "--reference-end", "2049-07-11T00:20:00Z",
                "--start", "2049-07-11T00:30:00Z", "--end", "2049-07-11T00:45:00Z",
                "--reason", "合成数据核查同窗图件", "--out", "work/two-windows"]
        result = self.run_tool("series", args)
        errors = "\n".join(path.read_text() for path in (self.job / "work").rglob("plot.stderr.txt"))
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout + errors)
        receipt = json.loads((self.job / "work/two-windows/delivery_receipt.json").read_text())
        self.assertEqual(receipt["status"], "delivered_visual_review_pending")
        self.assertGreater(len(list((self.job / "work/two-windows").glob("*.png"))), 0)

    def test_prepared_windows_preserve_facts_and_submit_with_mock_author(self):
        node = os.environ.get("DOMEYE_REPORT_TEST_NODE") or shutil.which("node")
        if self.font is None or not node:
            self.skipTest("未配置测试中文字体或 Node")
        bundle = self.job / "input/bundle"
        manifest = json.loads((bundle / "manifest.json").read_text())
        manifest["scope"]["collector"] = "rrc25"
        (bundle / "manifest.json").write_text(json.dumps(manifest))
        request = dict(jobDir=str(self.root / "prepared-job"), bundleDir=str(bundle), repoRoot=str(REPO),
                       pythonPath=sys.executable, fontPath=str(self.font), modelConfigPath=str(self.root / "unused-private-config"),
                       maxCostCny=2.76, maxCalls=4, timeoutSeconds=100,
                       task=dict(mode="windows", asns=["65001"],
                                 reference=dict(start="2049-07-11T00:05:00Z", end="2049-07-11T00:20:00Z"),
                                 comparison=dict(start="2049-07-11T00:30:00Z", end="2049-07-11T00:45:00Z")))
        code = r'''
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runWorker} from './apps/query/reporting/worker.mjs';
import {decodeWindowFacts} from './apps/query/reporting/writer.mjs';
let text='';for await(const chunk of process.stdin)text+=chunk;const request=JSON.parse(text);
let calls=0,pinned=null;
const prose='# 合成两窗报告\n\n'+('本段是模拟作者提供的测试正文，用于验证固定事实写作和图文交付。测试不代表真实事件分析结论。\n\n'.repeat(14));
const result=await runWorker(request,{callerFactory:async()=>({ledger:{occupiedCny:0,calls:0,uncertain:false},call:async context=>{
  calls++;const evidence=JSON.parse(await readFile(request.jobDir+'/work/.tool-results/prepared-evidence.json'));
  const original=JSON.parse(await readFile(request.jobDir+'/work/window_evidence/comparison.json'));
  assert.deepEqual(decodeWindowFacts(evidence),original.facts);
  assert.ok(original.facts.some(fact=>fact.values.comparison.missing_values>0));
  assert.ok(original.facts.some(fact=>fact.values.comparable_summary.qualified===false));
  assert.ok(original.facts.some(fact=>fact.values.comparable_summary.ratio===null));
  assert.match(context.messages[0].content,/prepared_two_window_evidence/);
  assert.ok(!context.messages[0].content.includes('DO_NOT_COPY_FINISHED_ANSWER'));
  if(pinned===null)pinned=context.messages[0].content;else assert.equal(context.messages[0].content,pinned);
  if(calls===1)return {role:'assistant',stopReason:'toolUse',content:[{type:'thinking',thinking:'合成冗长推理'.repeat(7000)},
    {type:'toolCall',id:'draft',name:'write_text',arguments:{path:'work/report.md',content:prose}},
    {type:'toolCall',id:'notes',name:'write_text',arguments:{path:'work/analysis_record.md',content:'合成分析记录：保留全部计算字段，缺测未替换为零。PNG 留待独立审阅。'}}]};
  return {role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'submit',name:'submit_report',arguments:{report_path:'work/report.md',analysis_record_path:'work/analysis_record.md'}}]};
}})});
assert.equal(result.state,'submitted');assert.equal(calls,2);
const receipt=JSON.parse(await readFile(request.jobDir+'/submission.json'));
assert.equal(receipt.reviewRequired,true);assert.equal(receipt.assembly.embeddedPngCount,6);
assert.equal(JSON.parse(await readFile(request.jobDir+'/input-verification.json')).verified,true);
console.log(JSON.stringify({state:result.state,calls,figures:receipt.assembly.embeddedPngCount,paidRequests:0}));
'''
        result = subprocess.run([node, "--input-type=module", "-e", code], cwd=REPO,
                                input=json.dumps(request), text=True, capture_output=True, timeout=100)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual(json.loads(result.stdout)["paidRequests"], 0)


if __name__ == "__main__":
    unittest.main()
