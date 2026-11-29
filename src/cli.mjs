#!/usr/bin/env node
// orch —— 编排 DSL 的降低、模拟、等价核查与前台对账命令行。
// 所有结果以 JSON 打印，便于复跑与机器核对；核查失败时退出码非 0。

import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from './parser.mjs';
import { loadHosts, DEFAULT_HOSTS, hostFromRecord, DEFAULT_REGISTRY } from './hosts.mjs';
import { lower } from './lowering.mjs';
import { simulate } from './simulator.mjs';
import {
  compareRuns,
  enumerateScenarios,
  verifyAcrossScenarios,
} from './equivalence.mjs';
import { reconcile, reconcileRecords } from './reconcile.mjs';

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

async function readJson(path) {
  return JSON.parse(await readFile(resolve(path), 'utf8'));
}

function buildHosts(records) {
  if (!records?.hosts) return loadHosts();
  const out = {};
  for (const [name, rec] of Object.entries(records.hosts)) {
    out[name] = { ...hostFromRecord(rec, name), name };
  }
  return out;
}

function parseScenario(value) {
  if (!value) return {};
  try {
    return JSON.parse(value);
  } catch (err) {
    fail(`--scenario 必须是 JSON：${err.message}`);
  }
}

// 从 records.traces 推断每个 run 的场景：
// 含 cancel 痕迹即取消场景；含 error: 即对应作业失败；否则按 ok 结算。
function inferRunScenarios(records, program) {
  const map = {};
  const awaitNames = program.steps.filter(s => s.kind === 'await').map(s => s.name);
  for (const trace of records.traces ?? []) {
    const outcomes = {};
    for (const name of awaitNames) {
      const short = name.split('-')[0];
      outcomes[name] = trace.seq.some(evt => evt === `error:${short}`) ? 'error' : 'ok';
    }
    const canceled = trace.seq.includes('cancel');
    map[trace.run] = canceled
      ? {
          outcomes,
          cancel: [{ target: 'draft', afterTurn: 0 }],
        }
      : { outcomes, cancel: [] };
  }
  return map;
}

const [, , command, ...rest] = process.argv;
const flags = Object.fromEntries(
  rest.filter(a => a.startsWith('--')).map(a => {
    const [key, val] = a.replace(/^--/, '').split('=');
    return [key, val ?? true];
  }),
);
const positional = rest.filter(a => !a.startsWith('--'));

async function loadProgram() {
  const sourcePath = resolve(flags.program ?? positional[0] ?? 'fixtures/program.txt');
  const source = await readFile(sourcePath, 'utf8');
  return { program: parse(source), sourcePath };
}

async function main() {
  switch (command) {
    case 'parse': {
      const { program, sourcePath } = await loadProgram();
      print({ sourcePath, program });
      return;
    }

    case 'lower': {
      const { program } = await loadProgram();
      const records = flags.records ? await readJson(flags.records) : null;
      const hosts = buildHosts(records);
      const target = flags.host ?? 'compact';
      const host = hosts[target] ?? fail(`未知宿主 ${target}，可选：${Object.keys(hosts).join(', ')}`);
      const plan = lower(program, host, DEFAULT_REGISTRY);
      print(plan);
      return;
    }

    case 'simulate': {
      const { program } = await loadProgram();
      const records = flags.records ? await readJson(flags.records) : null;
      const hosts = buildHosts(records);
      const target = flags.host ?? 'native';
      const host = hosts[target] ?? fail(`未知宿主 ${target}，可选：${Object.keys(hosts).join(', ')}`);
      const scenario = parseScenario(flags.scenario);
      print(simulate(program, host, scenario, DEFAULT_REGISTRY));
      return;
    }

    case 'explore': {
      const { program } = await loadProgram();
      const records = flags.records ? await readJson(flags.records) : null;
      const hosts = buildHosts(records);
      const target = flags.host ?? 'compact';
      const host = hosts[target] ?? fail(`未知宿主 ${target}`);
      const scenarios = enumerateScenarios(program, {
        includeCancel: flags.includeCancel === true || flags.includeCancel === 'true',
      });
      const runs = scenarios.map(scenario => simulate(program, host, scenario, DEFAULT_REGISTRY));
      const distinct = new Map();
      for (const run of runs) {
        const key = JSON.stringify(run.trace);
        if (!distinct.has(key)) distinct.set(key, run);
      }
      print({
        host: target,
        scenarioCount: scenarios.length,
        distinctTraceCount: distinct.size,
        runs,
      });
      return;
    }

    case 'verify': {
      const { program } = await loadProgram();
      const records = flags.records ? await readJson(flags.records) : null;
      const hosts = buildHosts(records);
      const conservative = hosts[flags.sourceHost ?? 'native'] ?? fail('源宿主未知');
      const aggressive = hosts[flags.targetHost ?? 'compact'] ?? fail('目标宿主未知');
      const scenarios = flags.all
        ? enumerateScenarios(program, { includeCancel: true })
        : [parseScenario(flags.scenario)];
      const report = verifyAcrossScenarios(
        scenario => simulate(program, conservative, scenario, DEFAULT_REGISTRY),
        scenario => simulate(program, aggressive, scenario, DEFAULT_REGISTRY),
        scenarios,
      );
      print({
        sourceHost: conservative.name,
        targetHost: aggressive.name,
        ...report,
        conservativeFormWhenRejected: 'native（combine=false，逐 await 保留轮次，ack=inline）',
      });
      if (!report.equivalent) process.exit(2);
      return;
    }

    case 'reconcile': {
      const { program } = await loadProgram();
      const recordsPath = flags.records ?? positional[1] ?? 'fixtures/records.json';
      const records = await readJson(recordsPath);
      const hosts = buildHosts(records);
      const scenarios = flags.all
        ? enumerateScenarios(program, { includeCancel: true })
        : [parseScenario(flags.scenario)];
      const runScenarios = inferRunScenarios(records, program);
      const report = reconcileRecords(program, records, {
        hosts,
        scenarios,
        registry: DEFAULT_REGISTRY,
        runScenarios,
      });
      print({ recordsPath, runScenarios, ...report });
      if (!report.ok) process.exit(2);
      return;
    }

    default:
      fail(
        [
          '用法: orch <command> [program.orch] [flags]',
          '命令:',
          '  parse       解析 DSL 并打印带源位置的 AST',
          '  lower       按宿主降低为 turn 计划，含融合/拒绝与冲突源位置',
          '  simulate    在指定宿主与场景下本地执行，输出轨迹/回执/诊断',
          '  explore     枚举合法调度（错误×取消相对位置）并去重轨迹',
          '  verify      比较保守宿主与合并宿主的观察等价，给可复跑 witness',
          '  reconcile   用前台已送/已撤销/未确认事件核对实际执行记录',
        ].join('\n'),
      );
  }
}

main().catch(err => {
  fail(`${err.code ? `[${err.code}] ` : ''}${err.message}`);
});

// 允许作为库被 import 时不触发 CLI。
export { main };
