#!/usr/bin/env node
/**
 * minwon-harness CLI — 하네스 진입점.
 *
 *   단건:  tsx src/cli.ts --text "민원 내용"        (또는 --file 경로)
 *   배치:  tsx src/cli.ts --batch complaints.jsonl  (한 줄 = {"id":"..","text":".."})
 *   모의:  --mock  (API 키 없이 전체 파이프라인·재시도 루프 재현)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  DEFAULT_MODELS,
  DEFAULT_RUBRIC_THRESHOLD,
  OPENROUTER_BASE_URL,
  VERSION,
  clampRetries,
  crossCheckWarnings,
  formatCostUsd,
  type HarnessConfig,
} from './config.js';
import { loadEvidenceBase } from './evidence.js';
import { MockClient, OpenRouterClient } from './llmClient.js';
import { c } from './log.js';
import { writeBatchSummary, writeRunOutputs } from './output.js';
import { runPipeline } from './pipeline.js';
import type { RoleModels, RunLog } from './types.js';

const HELP = `minwon-harness v${VERSION} — 민원 답변초안 작성 AI 에이전트 하네스

사용법:
  tsx src/cli.ts --text "민원 내용"            단건 처리 (직접 입력)
  tsx src/cli.ts --file <경로>                 단건 처리 (텍스트 파일)
  tsx src/cli.ts --batch <경로.jsonl>          배치 처리 (한 줄 = {"id":"..","text":".."})

옵션:
  --mock                     API 키 없이 모의 LLM으로 실행 (재시도 루프 데모 포함)
  --retries <0-3>            검증 실패 시 재시도 횟수 (기본 1)
  --concurrency <n>          배치 동시 처리 건수 (기본 2)
  --out <dir>                출력 디렉터리 (기본 ./out)
  --org <기관명>             프롬프트·답변서의 기관명 (기본 한국석유관리원)
  --knowledge <경로>         법령 지식베이스 JSON (기본 knowledge/petro-regulations.json)
  --id <id>                  단건 민원 ID 지정
  --model-classify <id>          ① 분석·분류 모델
  --model-classify-review <id>   ② 분류 검증 모델
  --model-draft <id>             ③ 답변 생성 모델
  --model-rubric <id>            ④ 루브릭 채점 모델
  -h, --help                 도움말

환경변수:
  OPENROUTER_API_KEY         실 호출 시 필수 (.env 파일 지원)
  OPENROUTER_BASE_URL        프록시/모의 서버 오버라이드
  ORG_NAME                   기관명 기본값 오버라이드
`;

// ─────────────────────────────── .env / 인자 파싱 ───────────────────────────────

function loadDotEnv(): void {
  try {
    const raw = fs.readFileSync('.env', 'utf-8');
    for (const line of raw.split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[1] && process.env[m[1]] === undefined) {
        process.env[m[1]] = (m[2] ?? '').replace(/^["']|["']$/g, '');
      }
    }
  } catch {
    /* .env 없음 — 무시 */
  }
}

interface CliArgs {
  text?: string;
  file?: string;
  batch?: string;
  id?: string;
  retries: number;
  concurrency: number;
  mock: boolean;
  out: string;
  org?: string;
  knowledge: string;
  models: Partial<RoleModels>;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    retries: 1,
    concurrency: 2,
    mock: false,
    out: 'out',
    knowledge: 'knowledge/petro-regulations.json',
    models: {},
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? '';
    switch (a) {
      case '--text':
        args.text = next();
        break;
      case '--file':
        args.file = next();
        break;
      case '--batch':
        args.batch = next();
        break;
      case '--id':
        args.id = next();
        break;
      case '--retries':
        args.retries = clampRetries(parseInt(next(), 10));
        break;
      case '--concurrency':
        args.concurrency = Math.max(1, Math.min(8, parseInt(next(), 10) || 2));
        break;
      case '--mock':
        args.mock = true;
        break;
      case '--out':
        args.out = next();
        break;
      case '--org':
        args.org = next();
        break;
      case '--knowledge':
        args.knowledge = next();
        break;
      case '--model-classify':
        args.models.classify = next();
        break;
      case '--model-classify-review':
        args.models.classifyReview = next();
        break;
      case '--model-draft':
        args.models.draft = next();
        break;
      case '--model-rubric':
        args.models.rubric = next();
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
      default:
        console.error(`알 수 없는 옵션: ${a}`);
        process.exit(1);
    }
  }
  return args;
}

function timestampSlug(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ─────────────────────────────── 결과 출력 ───────────────────────────────

function stateColored(state: RunLog['finalState']): string {
  switch (state) {
    case '완료':
      return c.green('완료');
    case '검토필요':
      return c.yellow('검토필요');
    case '반려':
      return c.yellow('반려');
    default:
      return c.red('오류');
  }
}

function printSingleSummary(runlog: RunLog, paths: { answerPath: string; runlogPath: string }): void {
  const rel = (p: string) => path.relative(process.cwd(), p);
  console.log('');
  console.log(c.bold(`━━━ 결과: ${stateColored(runlog.finalState)} ━━━`));
  if (runlog.classification) {
    const cl = runlog.classification;
    console.log(`분류      ${cl.대분류} > ${cl.소분류} (${cl.처리유형} · 긴급도 ${cl.긴급도})`);
  }
  console.log(`사유      ${runlog.finalReason}`);
  console.log(
    `토큰      in ${runlog.totals.inputTokens.toLocaleString()} / out ${runlog.totals.outputTokens.toLocaleString()}` +
      ` · 예상 비용 ${formatCostUsd(runlog.totals.estCostUsd)} · 소요 ${(runlog.totals.durationMs / 1000).toFixed(1)}s`,
  );
  console.log(`답변서    ${c.cyan(rel(paths.answerPath))}`);
  console.log(`감사로그  ${c.cyan(rel(paths.runlogPath))}`);
}

// ─────────────────────────────── 배치 ───────────────────────────────

interface BatchItem {
  id: string;
  text: string;
}

function readBatchFile(filePath: string): BatchItem[] {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const items: BatchItem[] = [];
  let seq = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    seq++;
    try {
      const obj = JSON.parse(trimmed) as { id?: string; text?: string };
      items.push({ id: obj.id ?? `item-${seq}`, text: obj.text ?? '' });
    } catch {
      items.push({ id: `item-${seq}`, text: trimmed }); // JSON이 아니면 평문 취급
    }
  }
  return items;
}

async function runBatch(items: BatchItem[], config: HarnessConfig, client: InstanceType<typeof MockClient> | InstanceType<typeof OpenRouterClient>): Promise<number> {
  const batchDirName = `batch-${timestampSlug()}`;
  console.log(c.bold(`\n[배치] ${items.length}건 · 동시 처리 ${config.concurrency}건 → ${path.join(config.outDir, batchDirName)}\n`));

  const results: RunLog[] = new Array(items.length) as RunLog[];
  let cursor = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      const item = items[i];
      const prefix = c.dim(`[${item.id}]`);
      const log = (line: string) => console.log(`${prefix} ${line}`);
      const runlog = await runPipeline(item.id, item.text, client, config, log);
      results[i] = runlog;
      writeRunOutputs(runlog, config.outDir, batchDirName);
      log(`${c.bold('→')} ${stateColored(runlog.finalState)} ${c.dim(`(${runlog.finalReason})`)}`);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(config.concurrency, items.length) }, () => worker()),
  );

  const { summaryMdPath } = writeBatchSummary(results, config.outDir, batchDirName);
  const count = (s: RunLog['finalState']) => results.filter((r) => r.finalState === s).length;
  const totalCost = results.reduce((s, r) => s + r.totals.estCostUsd, 0);
  const totalIn = results.reduce((s, r) => s + r.totals.inputTokens, 0);
  const totalOut = results.reduce((s, r) => s + r.totals.outputTokens, 0);

  console.log('');
  console.log(c.bold(`━━━ 배치 완료: ${results.length}건 ━━━`));
  console.log(
    `상태      ${c.green(`완료 ${count('완료')}`)} · ${c.yellow(`검토필요 ${count('검토필요')}`)} · ${c.yellow(`반려 ${count('반려')}`)} · ${c.red(`오류 ${count('오류')}`)}`,
  );
  console.log(
    `토큰      in ${totalIn.toLocaleString()} / out ${totalOut.toLocaleString()} · 예상 비용 ${formatCostUsd(totalCost)}`,
  );
  console.log(`요약      ${c.cyan(path.relative(process.cwd(), summaryMdPath))}`);
  return count('오류') > 0 ? 1 : 0;
}

// ─────────────────────────────── main ───────────────────────────────

async function main(): Promise<void> {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.text && !args.file && !args.batch)) {
    console.log(HELP);
    process.exit(args.help ? 0 : 1);
  }

  const apiKey = process.env.OPENROUTER_API_KEY ?? '';
  if (!args.mock && !apiKey) {
    console.error(
      `${c.red('오류:')} OPENROUTER_API_KEY가 없습니다.\n` +
        `  - 실 호출: .env에 키를 넣거나 환경변수로 지정하세요 (.env.example 참고)\n` +
        `  - 키 없이 데모: ${c.bold('--mock')} 플래그를 사용하세요`,
    );
    process.exit(1);
  }

  const evidenceBase = loadEvidenceBase(args.knowledge);
  const config: HarnessConfig = {
    models: { ...DEFAULT_MODELS, ...args.models },
    evidenceBase,
    knowledgePath: args.knowledge,
    maxRetries: args.retries,
    rubricThreshold: DEFAULT_RUBRIC_THRESHOLD,
    outDir: args.out,
    mock: args.mock,
    concurrency: args.concurrency,
    org: args.org ?? process.env.ORG_NAME ?? '한국석유관리원',
    apiKey,
    baseUrl: process.env.OPENROUTER_BASE_URL ?? OPENROUTER_BASE_URL,
  };

  console.log(
    c.bold(`━━━ minwon-harness v${VERSION} ━━━`) +
      c.dim(
        ` ${config.mock ? '모의(mock) 모드' : '실 호출(OpenRouter)'} · 재시도 ${config.maxRetries}회 · 기관 ${config.org} · 근거 ${evidenceBase.length}건`,
      ),
  );
  if (evidenceBase.length === 0) {
    console.log(`${c.yellow('⚠ 지식베이스 없음:')} ${args.knowledge} — 근거 없음 모드(법령 인용 금지)로 실행합니다.`);
  }
  for (const w of crossCheckWarnings(config.models)) {
    console.log(`${c.yellow('⚠ 교차검증 경고:')} ${w}`);
  }
  console.log('');

  const client = config.mock ? new MockClient() : new OpenRouterClient(config.apiKey, config.baseUrl);

  // 배치 모드
  if (args.batch) {
    const items = readBatchFile(args.batch);
    if (items.length === 0) {
      console.error(`${c.red('오류:')} 배치 파일에 처리할 항목이 없습니다: ${args.batch}`);
      process.exit(1);
    }
    process.exit(await runBatch(items, config, client));
  }

  // 단건 모드
  const text = args.text ?? fs.readFileSync(args.file as string, 'utf-8');
  const id = args.id ?? (args.file ? path.basename(args.file).replace(/\.[^.]+$/, '') : 'single');
  const runlog = await runPipeline(id, text, client, config, console.log);
  const paths = writeRunOutputs(runlog, config.outDir);
  printSingleSummary(runlog, paths);
  process.exit(runlog.finalState === '오류' ? 1 : 0);
}

main().catch((err) => {
  console.error(c.red(`치명적 오류: ${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
});
