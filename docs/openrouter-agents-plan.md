# OpenRouter 에이전트 통합 설계서 (Plan)

> 목적: 기존 "Claude Code 전용 시각화" 도구인 Pixel Agents를,
> **OpenRouter API 키로 임의의 LLM 모델을 각 캐릭터에 붙여 자율적으로 "일하고 움직이게"** 만든다.
> 결과물은 별도 터미널 UI가 아니라 **웹(standalone `npx pixel-agents`) 화면**으로 본다.

---

## 0. 요약 (TL;DR)

- **가능한가?** → 가능하다. 이 프로젝트는 "에이전트의 행동 이벤트(AgentEvent)를 받아 픽셀 캐릭터로 그려주는 시각화 엔진"이라서, **이벤트를 만들어 넣어주기만 하면** Claude든 OpenRouter든 상관없이 똑같이 그려진다.
- **무엇을 새로 만드나?** → 서버 안에 ① OpenRouter를 호출하는 **에이전트 엔진**, ② 그 행동을 기존 파이프라인에 흘려보내는 **`openrouter` provider**, ③ 키/모델/페르소나를 설정하는 **웹 UI 패널**.
- **무엇을 건드리지 않나?** → 기존 Claude provider, 픽셀 렌더러, 캐릭터 FSM, 트랜스포트, 레이아웃 에디터는 거의 그대로 둔다 (strict layering 유지).
- **전달 방식 선택 근거** → 웹. 렌더링·애니메이션·편집기·사운드가 전부 `webview-ui/`에 이미 구현되어 있다. 터미널 방식은 렌더러를 처음부터 다시 만들어야 해서 비효율.

---

## 1. 현재 구조 이해 (왜 이게 쉽게 되는가)

기존 데이터 흐름 (CLAUDE.md 기준):

```
Claude 훅/JSONL ──> provider.normalizeHookEvent() ──> AgentEvent (정규화된 행동)
                                                           │
                                                           ▼
                                                     AgentRuntime (kind으로 분기)
                                                           │
                                                           ▼
                                                     AgentStateStore (상태 변경 + 이벤트)
                                                           │
                                                           ▼
                                          WebSocket(standalone) ──> webview 캐릭터 애니메이션
```

핵심 통찰: **런타임은 "어떤 CLI인지" 전혀 모른다.** 오직 `AgentEvent.kind`(`toolStart`, `toolEnd`, `turnEnd`, `sessionStart`, `sessionEnd` 등)만 보고 캐릭터를 움직인다.

`AgentEvent` 종류 (`core/src/provider.ts`):

| kind                      | 캐릭터에 미치는 효과                       |
| ------------------------- | ------------------------------------------ |
| `sessionStart`            | 캐릭터 등장(matrix 스폰 효과), 자리로 이동 |
| `toolStart` (write류)     | 자리에서 **타이핑** 애니메이션 + 상태 라벨 |
| `toolStart` (read류)      | **읽기** 애니메이션                        |
| `toolEnd`                 | 행동 종료                                  |
| `turnEnd` (awaitingInput) | "입력 대기" 녹색 체크 말풍선 + 알림음      |
| `turnEnd`                 | "완료" 상태, 잠시 후 idle wander           |
| `permissionRequest`       | 노란 "..." 말풍선                          |
| `sessionEnd`              | 캐릭터 퇴장(despawn 효과)                  |
| `subagentStart/End`       | 서브 에이전트 캐릭터                       |

→ **우리가 할 일은 OpenRouter 에이전트의 진행 상태를 위 kind로 번역해 흘려보내는 것뿐이다.**

---

## 2. 핵심 설계 결정

### 결정 1 — 전달 방식: 웹 (standalone)

`npx pixel-agents` → Fastify 서버가 SPA를 같은 포트에 서빙하고 WebSocket으로 상태 push. 사용자는 브라우저로 본다. 픽셀 사무실 UI를 그대로 재사용.

### 결정 2 — 에이전트 실행 위치: 서버

LLM 호출 루프는 **서버(Node)에서** 돈다. 이유:

- API 키가 브라우저에 노출되지 않는다 (서버 메모리/`~/.pixel-agents`에만 보관).
- 여러 에이전트를 동시에 돌리는 동시성/레이트리밋 제어가 한 곳에서 가능.
- 기존 런타임이 서버에 있어 이벤트 주입이 자연스럽다.

### 결정 3 — 통합 지점: 신규 `openrouter` provider + 엔진

Claude 전용 코드(`providers/hook/claude/`)는 손대지 않는다. 형제 디렉터리 `providers/openrouter/`를 새로 만든다. CLAUDE.md가 명시한 확장 모델 그대로:

> "새 CLI 통합은 `server/src/providers/.../<id>/` 하위 디렉터리 하나. 런타임/UI/기존 provider 변경 0."

### 결정 4 — 이벤트 주입 방식: 런타임 직접 호출 (HTTP 훅 우회)

Claude는 외부 프로세스라 HTTP POST로 훅을 받지만, OpenRouter 엔진은 **같은 서버 프로세스 안**에 있다. 그래서 HTTP를 거치지 않고 엔진이 `AgentEvent`를 만들어 런타임/스토어에 직접 넣는 얇은 어댑터를 둔다. (초기 프로토타입에서는 디버깅 편의상 내부적으로 `handleHookEvent` 경유도 가능 — 2단계에서 결정.)

### 결정 5 — 모델 목록은 "설정 가능"하게

첨부 이미지의 모델 ID들(`google/gemma-4-31b-it`, `qwen/qwen3.5-plus-02-15`, `nvidia/nemotron-3-super-120b-a12b`, `microsoft/phi-4`, `meta-llama/llama-4-maverick`, `mistralai/mistral-small-3.2-24b-instruct`, `google/gemini-2.5-flash`)을 **기본 프리셋**으로 넣되, OpenRouter는 모델 ID가 자주 바뀌므로 사용자가 임의 ID도 입력할 수 있게 한다. (이 중 일부는 미래/가칭 ID일 수 있어 실제 OpenRouter 카탈로그에 존재해야 호출이 성공한다.)

---

## 3. "에이전트가 무엇을 하는가" — 동작 모델

> ✅ **확정 (2026-06-26):** MVP는 **모드 A (작업 지시형)**, **실제 도구 실행 없이 시각화만**.
> 모드 B/C는 이후 확장 후보로만 남긴다.

### 모드 A — 작업 지시형 ✅ 채택

- 사용자가 각 에이전트에 **페르소나(시스템 프롬프트) + 작업(task)** 을 준다.
- 서버가 각 에이전트마다 OpenRouter 채팅 루프를 돈다.
- LLM이 스트리밍으로 토큰을 뱉는 동안 → **타이핑 애니메이션**. "생각 중"이면 → 읽기. 한 턴 끝 → 완료/대기.
- 실제 파일 시스템 도구 실행은 **하지 않는다**(✅ 확정). 대신 LLM이 "내가 X를 한다"고 말하면 그걸 활동 라벨로 보여준다 (모의 도구).

### 모드 B — 멀티 에이전트 협업/대화 (이후 확장 후보)

- 공용 "팀 채팅" 채널. 에이전트들이 서로의 발화를 컨텍스트로 받아 한 명씩 돌아가며 발화.
- 한 명이 말할 때 타이핑, 끝나면 옆 캐릭터가 이어받음 → 사무실에서 회의하는 느낌.
- 기존 Team/Subagent 시각화 자산 일부 재활용 가능.

### 모드 C — 앰비언트 시뮬레이션 (이후 확장 후보)

- 작업 없이, 각 에이전트가 주기적으로 가벼운 프롬프트를 호출해 "살아있는 사무실" 연출. 비용 최소화용.

---

## 4. 컴포넌트 설계

### 4.1 신규: OpenRouter 클라이언트

`server/src/providers/openrouter/openRouterClient.ts`

- `POST https://openrouter.ai/api/v1/chat/completions` (스트리밍 SSE).
- 헤더: `Authorization: Bearer <key>`, `HTTP-Referer`, `X-Title: Pixel Agents`.
- 입력: `{ model, messages, stream: true }`. 출력: 토큰 콜백 + 종료 콜백.
- 에러/레이트리밋/타임아웃 처리 → 실패 시 캐릭터는 "오류" 상태로.

### 4.2 신규: 에이전트 엔진

`server/src/providers/openrouter/openRouterEngine.ts`

- `startAgent({ id, name, model, systemPrompt, task })` → 세션 ID 생성, 루프 시작.
- 루프 한 턴:
  1. `sessionStart` emit (최초 1회) → 캐릭터 등장.
  2. 모델 호출 시작 → `toolStart`(예: `toolName: 'Think'` 또는 `'Generate'`) emit.
  3. 스트리밍 진행 중 → `progress` emit (활동 라벨에 토큰 일부/요약 표시).
  4. 응답 완료 → `toolEnd` + `turnEnd` emit.
  5. (모드 A) 다음 작업 없으면 `turnEnd(awaitingInput:true)` → 대기 말풍선.
- `stopAgent(id)` → `sessionEnd` emit → 캐릭터 퇴장.
- 동시성 제한(예: 최대 4~6 병렬), 토큰/요청 카운터, 비용 추정(이미지의 단가표 사용).

### 4.3 신규: provider 정의

`server/src/providers/openrouter/openrouter.ts` — `HookProvider`(또는 경량 변형) 구현:

- `normalizeHookEvent`: 엔진이 내부적으로 hook 형태를 쓸 경우 번역. 직접 주입 방식이면 최소 구현.
- `formatToolStatus`: `Generate` → "응답 생성 중…", `Think` → "생각 중…".
- `readingTools` / `subagentToolNames` / `permissionExemptTools` 세트 정의.
- `installHooks`/`uninstallHooks`: OpenRouter는 외부 훅이 없으므로 **no-op**.

### 4.4 신규: 설정/제어 채널 (프로토콜 확장)

`core/asyncapi.yaml`에 ClientMessage/ServerMessage 변형 추가 후 코드 생성(`npm run asyncapi:generate`). 추가 메시지(초안):

- ClientMessage: `setOpenRouterKey`, `addOpenRouterAgent`(name, model, systemPrompt, task), `startOpenRouterAgent`, `stopOpenRouterAgent`, `sendAgentMessage`.
- ServerMessage: `openRouterAgentState`(상태/비용/토큰), `openRouterError`.
- 키는 webview에 되돌려 보내지 않는다(보관 여부만 boolean으로).

> ⚠️ CI에 AsyncAPI ↔ `core/src/messages.ts` drift 체크가 있으므로 yaml 수정 후 반드시 코드 생성 커밋.

### 4.5 신규: 영속화

`~/.pixel-agents/openrouter.json`

```jsonc
{
  "apiKey": "sk-or-...", // 로컬 전용. (선택) OS 키체인/암호화 검토
  "agents": [
    { "name": "Alice", "model": "google/gemini-2.5-flash", "systemPrompt": "...", "task": "..." },
  ],
}
```

`FileStateAdapter` 네임스페이스 규약과 일관되게 둔다.

### 4.6 신규: 웹 UI 패널

`webview-ui/src/components/OpenRouterPanel.tsx` (설정 모달 안 탭 또는 별도 패널):

- API 키 입력(마스킹) + 저장.
- 에이전트 추가 폼: 이름, 모델 드롭다운(7종 프리셋 + 커스텀 입력), 페르소나, 작업.
- 에이전트별 시작/정지 버튼, 현재 상태/누적 비용 표시.
- 픽셀 아트 스타일 규칙 준수(인라인 색상 금지 → `constants.ts`, `var(--pixel-*)`, FS Pixel Sans). ESLint 커스텀 룰이 PR 차단하므로 주의.

---

## 5. 단계별 구현 계획 (마일스톤)

### M1 — 뼈대 + 단일 에이전트 (가치 검증)

1. `openRouterClient.ts`: 키 하나로 한 모델 스트리밍 호출 성공(서버 콘솔에서).
2. `openRouterEngine.ts`: 하드코딩된 에이전트 1명 → `sessionStart → toolStart → toolEnd → turnEnd` 직접 주입.
3. cli.ts에서 엔진 인스턴스화(임시: 환경변수 `OPENROUTER_API_KEY`로 키 주입).
4. **성공 기준:** 브라우저에 캐릭터 1명이 등장해 타이핑하다가 대기 상태가 된다.

### M2 — 다중 에이전트 + 모델 매핑

1. 에이전트 N명 동시 실행, 각자 다른 모델/페르소나.
2. 동시성 제한·에러 처리·세션 정리.
3. **성공 기준:** 모델별로 캐릭터들이 동시에 각자 일한다.

### M3 — 웹 UI 제어

1. AsyncAPI 메시지 추가 + 코드 생성 + drift 통과.
2. OpenRouterPanel: 키/에이전트 CRUD, 시작/정지.
3. 영속화(`openrouter.json`).
4. **성공 기준:** 터미널 손 안 대고 브라우저에서 키 넣고 에이전트 만들고 돌린다.

### M4 — 다듬기

1. 비용/토큰 카운터 + 단가표 표시.
2. (선택) 모드 B 협업/대화 채널.
3. 상태 라벨에 실제 모델 발화 요약 표시.
4. 문서/README, 간단한 server vitest 테스트(엔진 이벤트 매핑).

---

## 5.5 진행 로그 & 체크포인트 전략 (롤백 안전장치)

> 목적: **각 단계가 완성되면 그 결과를 기록하고 git으로 고정**한다.
> 다음 단계에서 실패하거나 코드가 꼬이면, 마지막 정상 체크포인트로 안전하게 되돌린다.

### 규칙 (개발 진행 시 매 마일스톤마다 반복)

1. **단계 시작 전**: 작업 브랜치에서 진행. (예: `git switch -c feat/openrouter`)
2. **단계 완료 시 (성공 기준 충족하면)**:
   - 아래 **진행 로그 표**의 해당 행을 `✅ 완료`로 갱신하고, 무엇을·어떻게·검증 결과를 한 줄로 기록.
   - git 커밋: `git add -A && git commit -m "feat(openrouter): M<n> <요약>"`
   - 마일스톤 태그: `git tag openrouter-M<n>` (되돌아갈 앵커)
3. **다음 단계에서 실패/꼬임 발생 시** (롤백 절차):
   - 작업 중 변경만 폐기: `git restore .` (커밋 안 한 변경 되돌림)
   - 직전 마일스톤으로 완전 복귀: `git reset --hard openrouter-M<n>`
   - 또는 일부만 살리고 싶으면: `git stash` 후 선별 적용.
4. **절대 규칙**: 정상 동작하는 마일스톤 커밋 위에 검증 안 된 변경을 덮어쓰지 않는다. 항상 새 커밋으로 쌓는다.

### 진행 로그 표

| 단계                           | 상태    | 완료일     | 커밋/태그         | 검증 결과 / 메모                                                                                                                                                          |
| ------------------------------ | ------- | ---------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 설계 문서 작성                 | ✅ 완료 | 2026-06-26 | `b10922b`         | 동작 모드/통합 방식 확정. `docs/openrouter-agents-plan.md`                                                                                                                |
| M1 — 뼈대 + 단일 에이전트      | ✅ 완료 | 2026-06-26 | `openrouter-M1`   | 엔진→broadcast→WS 파이프라인 검증 PASS(7/7, 모의 SSE). 실제 키 입력 시 캐릭터가 읽기→타이핑(스트리밍)→완료 대기. `server.test.ts` 회귀 없음                               |
| M2 — 다중 에이전트 + 모델 매핑 | ✅ 완료 | 2026-06-26 | `openrouter-M2`   | 동시성 상한+시차 스폰+에러 격리. 모의 6/6 PASS, 실제 키로 Gemini/Phi/Mistral 3모델 동시 작업 확인                                                                         |
| M3 — 웹 UI 제어                | ✅ 완료 | 2026-06-26 | `openrouter-M3`   | AsyncAPI 6메시지 추가+생성+drift통과. 동적 add/start/stop/remove+키, openrouter.json 영속화, 웹 패널. 검증: M3b WS 10/10, M3c 실제 브라우저 7/7                           |
| M3.5 — 민원 처리 파이프라인    | ✅ 완료 | 2026-06-26 | `openrouter-M3_5` | 4역할 캐릭터 + 분류→검증→답변→검증 + 재시도 루프. 검증: M3.5b WS 9/9(재시도 fail→pass, 최종 완료), M3.5c 실브라우저 6/6. 덤: 깨진 layout.json→기본 폴백(마젠타 바닥 수정) |
| M4 — 다듬기 (비용/안정화)      | ✅ 완료 | 2026-06-26 | `openrouter-M4`   | 단가표 기반 비용 카운터(에이전트별·민원 총/단계별) + 에러 표시. 검증: 실브라우저 5/5(280k→$0.0801 검산 일치). 캐릭터 라운지 휴식도 포함                                   |

> 상태 표기: ⬜ 대기 / 🟡 진행중 / ✅ 완료 / 🔴 막힘(이유 메모)

### 각 마일스톤 "완료" 판정 체크리스트 (회귀 방지)

마일스톤을 ✅로 올리기 전 매번 확인:

- [ ] 성공 기준(브라우저에서 눈으로 확인)을 충족했다.
- [ ] `npm run check-types` 통과.
- [ ] 기존 Claude 경로가 여전히 동작한다 (회귀 없음).
- [ ] AsyncAPI를 수정했다면 `npm run asyncapi:generate` 실행 후 drift 없음.
- [ ] 커밋 + 태그 완료, 진행 로그 표 갱신.

---

## 5.6 M1 결과물 & 실행 방법

**추가된 파일**

- `server/src/providers/openrouter/constants.ts` — 모델 프리셋(7종), 기본값, 타이밍/토큰 상한.
- `server/src/providers/openrouter/openRouterClient.ts` — 글로벌 `fetch` 기반 OpenRouter 스트리밍 클라이언트(SSE 파싱, `OPENROUTER_BASE_URL` 오버라이드 지원).
- `server/src/providers/openrouter/openRouterEngine.ts` — 에이전트 생성 + 읽기/타이핑 애니메이션 broadcast + LLM 턴 루프.

**수정된 파일 (최소·가산적)**

- `server/src/cli.ts` — `OPENROUTER_API_KEY` 있으면 엔진 생성/배선/종료.
- `server/src/clientMessageHandler.ts`, `httpServer.ts`, `server.ts` — `onViewerReady` 콜백 한 줄씩 연결(뷰어 접속 시 라이브 생성).

> 메모: 기존 ServerMessage 타입(`agentToolStart`/`agentStatus`/`agentToolsClear`/`agentTokenUsage` 등)만 재사용 → **AsyncAPI 변경/ drift 없음**.

**실행 (실제 키로)**

```bash
# 1) 빌드 (최초 1회 또는 코드 변경 시)
npm install          # 최초 1회 (node_modules 없을 때)
npm run build        # 또는 빠르게: node esbuild.js && npm run build:webview

# 2) 키를 넣고 standalone 서버 실행
OPENROUTER_API_KEY="sk-or-..." \
OPENROUTER_MODEL="google/gemini-2.5-flash" \
OPENROUTER_MAX_TURNS=3 \
node dist/cli.js --port 3100
# Windows PowerShell:
#   $env:OPENROUTER_API_KEY="sk-or-..."; node dist/cli.js --port 3100

# 3) 브라우저로 http://127.0.0.1:3100 접속 → 캐릭터가 읽기→타이핑→완료 대기
```

환경변수: `OPENROUTER_API_KEY`(필수), `OPENROUTER_MODEL`, `OPENROUTER_AGENT_NAME`, `OPENROUTER_TASK`, `OPENROUTER_MAX_TURNS`, `OPENROUTER_BASE_URL`(프록시/모의용).

**알려진 한계 (다음 마일스톤에서 해결)**

- 단일 하드코딩 에이전트(M2에서 다중), 키/모델은 env로만(M3에서 웹 UI).
- 한 탭만 권장: 신규 접속 스냅샷(`existingAgents`)의 기존 플러시 타이밍 이슈로 두 번째 탭에는 캐릭터가 안 보일 수 있음(M3에서 정리).
- 표시 라벨은 턴 단위 정적(스트리밍 토큰 라이브 라벨은 M4).

**검증 메모**

- ✅ **실제 OpenRouter 키로 end-to-end 검증 완료 (2026-06-26).** `google/gemini-2.5-flash`가 실제 응답("…MERN stack. React for the frontend, Node.js/Express…"), WS 시퀀스 `agentCreated → active → Read → Write → toolsClear → tokenUsage → waiting` 정상.
- ✅ **프리셋 7개 모델 전부 OpenRouter 카탈로그에 실재 확인** (`GET /api/v1/models` 대조). 가칭 우려 해소.
- 모의 SSE 서버로 WS 메시지 시퀀스 7/7 PASS도 별도 확인.
- `npm run check-types` 통과, 신규/수정 파일 lint 통과.
- 유일하게 남은 것: 사람 눈으로 브라우저 픽셀 캐릭터 애니메이션 육안 확인(메시지 계약은 webview가 그리는 그대로라 사실상 확정).
- `npm run test:server`의 12개 실패는 이 **Windows 환경의 기존 이슈**(테스트의 HOME 오버라이드가 `os.homedir()`=USERPROFILE를 못 바꿔 발생하는 ENOENT). 내가 수정한 코드(`server.test.ts` 14/14)와는 무관. CI가 정식 기준.

---

## 5.7 M2 결과물 & 실행 방법

**무엇이 추가됐나 (전부 가산적, 신규 의존성 0)**

- 엔진에 **동시성 세마포어**(`maxConcurrent`, 기본 4) — N개 에이전트가 OpenRouter를 동시에 때리지 않게 in-flight 모델 호출 수를 제한. 슬롯 대기 중에도 캐릭터는 타이핑 애니메이션 유지.
- **시차 스폰**(`SPAWN_STAGGER_MS`, 700ms) — 캐릭터가 하나씩 등장해 자리 배정·스폰 효과가 깔끔.
- **에이전트별 에러 격리** — 한 모델이 실패해도 나머지는 계속 동작(각 `runAgent` try/catch).
- `cli.ts`에 **다중 에이전트 env 파서** — 여러 모델을 캐릭터에 매핑.

**실행 (여러 모델 동시에)**

```bash
npm run build   # 또는: node esbuild.js && npm run build:webview

# name=model 콤마 구분 (= 구분자라 모델의 :free 접미사 보존됨)
OPENROUTER_API_KEY="sk-or-..." \
OPENROUTER_AGENTS="Gemini=google/gemini-2.5-flash, Phi=microsoft/phi-4, Mistral=mistralai/mistral-small-3.2-24b-instruct" \
OPENROUTER_MAX_CONCURRENT=3 OPENROUTER_MAX_TURNS=3 \
node dist/cli.js --port 3100
# 이름 생략(bare model)도 가능 → 모델명에서 자동 작명: "meta-llama/llama-3.3-70b-instruct" → "Llama"
```

추가 env: `OPENROUTER_AGENTS`(다중), `OPENROUTER_MAX_CONCURRENT`. (단일 실행은 M1의 `OPENROUTER_MODEL`/`OPENROUTER_AGENT_NAME` 그대로 동작.)

**검증 메모**

- 모의 SSE로 6/6 PASS: 4명 생성·전원 완료·동시성 상한(max in-flight 2)·시차(~700ms)·매핑·`:free` 보존.
- ✅ 실제 키로 Gemini/Phi/Mistral 3모델 동시 실행, 각자 다른 실제 응답 확인.
- `check-types` / lint 통과.

**남은 한계 (M3)**: 에이전트 구성은 아직 env로만 → M3에서 웹 UI(키 입력·에이전트 CRUD·시작/정지)로 이동.

---

## 5.8 M3 결과물 & 실행 방법 (웹에서 전부 제어)

**무엇이 추가됐나**

- **프로토콜(M3a)**: AsyncAPI에 6개 메시지 추가 후 코드 생성(drift 통과).
  - ClientMessage: `setOpenRouterKey`, `addOpenRouterAgent`, `removeOpenRouterAgent`, `startOpenRouterAgent`, `stopOpenRouterAgent`.
  - ServerMessage: `openRouterState`(hasKey + 에이전트 목록·상태·토큰). **키 원문은 클라이언트로 안 보냄**.
- **서버(M3b)**: 엔진을 동적 제어(키 설정·add·start·stop·remove)로 리팩터링. `~/.pixel-agents/openrouter.json`(mode 0600) 영속화. env 에이전트는 ephemeral(자동시작·미저장).
- **웹 UI(M3c)**: 하단 툴바 **"AI Agents"** 버튼 → 모달. API 키 입력(마스킹)·저장, 에이전트 추가(이름+모델 드롭다운 7종/커스텀), 목록에서 Start/Stop/Remove + 상태·토큰 표시.

**실행 (이제 터미널 env 불필요)**

```bash
npm run build
node dist/cli.js --port 3100
# 브라우저 http://127.0.0.1:3100 → "AI Agents" → 키 입력 → 에이전트 추가 → Start
```

(env 방식도 그대로 동작 — M1/M2의 `OPENROUTER_API_KEY`/`OPENROUTER_AGENTS`는 ephemeral 자동시작으로 계속 지원.)

**검증 메모**

- M3a: `asyncapi:generate`(61 모델) + `asyncapi:validate` + drift 통과.
- M3b: WS로 키→추가→시작(캐릭터 생성)→정지(캐릭터 제거)→삭제 + openrouter.json 영속화 **10/10 PASS**.
- M3c: 실제 chromium에서 모달 열기→키 저장→추가→Start(서버 스폰)→영속화 + 페이지 에러 0 **7/7 PASS**.
- `npm run check-types` + 전체 `npm run lint`(서버+웹뷰, 픽셀 커스텀 룰 포함) 통과.

**남은 한계 (M4)**: 비용(단가표) 표시 없음, 다중 탭 동시 접속 시 스냅샷 타이밍 이슈(기존), 스트리밍 토큰 라이브 라벨 없음 → M4에서.

---

## 5.9 M3.5 — 민원 처리 파이프라인 (설계)

> 자유 에이전트(M1–M3)와 **별개로** 추가하는 구조화된 멀티 에이전트 워크플로. 기존은 무수정.

### 동작

민원 1건이 4단계를 거치고, 검증(②·④) 실패 시 피드백을 반영해 자동 재시도:

```
[민원] → ① 분석·분류 → ② 분류 검증 ─(불합격: 피드백→재분류)─┐
                              │(합격)                          │
                              ▼                                │◄┘
         ③ 답변 생성 → ④ 답변 검증 ─(불합격: 피드백→재작성)─┐
                              │(합격)                        │◄┘
                              ▼
                     [완료 / 검토필요 / 오류]
```

- 재시도 횟수 0~3회(설정). 분류가 끝내 불합격 → **검토필요**(답변 단계 진입 안 함). 답변이 끝내 불합격 → **검토필요**. 예외 → **오류**.

### 역할·모델 (기본 배정, 드롭다운 변경 가능)

| 단계        | 역할                         | 기본 모델                                  | 이유                         |
| ----------- | ---------------------------- | ------------------------------------------ | ---------------------------- |
| ① 분석·분류 | 요지 추출·대/소분류·처리유형 | `mistralai/mistral-small-3.2-24b-instruct` | 대량 단계 → 저렴 + JSON 안정 |
| ② 분류 검증 | 분류 타당성 감수             | `google/gemma-4-31b-it`                    | 분류와 다른 계열 교차검증    |
| ③ 답변 생성 | 개조식 답변 초안             | `qwen/qwen3.5-plus-02-15`                  | 한국어 공문 품질             |
| ④ 답변 검증 | 환각·완결성·톤 점검          | `nvidia/nemotron-3-super-120b-a12b`        | 생성과 다른 대형 모델로 엄격 |

> 검증자는 항상 생성자와 **다른 계열**(같은 모델은 같은 실수를 못 잡음).

### 구현 매핑

- **서버**: `complaintPipeline.ts` 오케스트레이터. 4개 고정 역할 캐릭터를 스토어에 생성, 단계별로 해당 캐릭터 애니메이션(active/타이핑→완료). 검증자는 `{"pass":bool,"feedback":"..."}` JSON 반환(관대 파싱). 모델 호출은 기존 `streamChat` 재사용.
- **프로토콜(M3.5a)**: ClientMessage `startComplaintPipeline`(모델 4개+재시도), ServerMessage `complaintPipelineState`(단계·시도·검증결과·분류·답변·최종상태).
- **UI(M3.5c)**: "민원 처리" 패널 — 샘플 민원 표시, 역할별 모델 드롭다운, 재시도(0~3), "처리 시작", 진행 상태/분류/답변/최종 결과 표시.
- **입력**: 고정 샘플 민원 1건(서버 상수). 추후 사용자 입력으로 확장 가능.
- **덤**: 마젠타 바닥(텍스처 누락) 이슈도 이때 함께 점검.

### 하위 단계

- M3.5a 프로토콜 추가+생성+drift, M3.5b 서버 오케스트레이터+WS 검증(재시도/최종상태), M3.5c UI 패널.

### 결과물 (구현 완료)

- **신규**: `complaintPipeline.ts`(오케스트레이터), `agentStateFactory.ts`(엔진/파이프라인 공용 AgentState 빌더), `webview-ui/.../ComplaintModal.tsx`, `modelPresets.ts`.
- **프로토콜**: `complaintPipelineState`(서버), `startComplaintPipeline`(클라) + `ComplaintModels/Verdict/RoleInfo`. 생성·drift 통과.
- **UI**: 하단 툴바 **"민원 처리"** 버튼 → 모달(역할별 모델 드롭다운, 재시도 0~3, 처리 시작, 진행·분류·답변·검증이력·최종상태).
- **실행**: `node dist/cli.js` → 브라우저 → (AI Agents에서 키 저장) → 민원 처리 → 처리 시작. 4명 캐릭터가 분류→검증→답변→검증 순서로 가동.
- **버그픽스**: `readLayoutFromFile`이 `tiles.length != cols*rows`인 깨진 레이아웃을 거부하고 기본 레이아웃으로 폴백(마젠타 바닥 원인 제거, 사용자 파일 비파괴).
- **남은 것**: 입력이 고정 샘플(추후 사용자 입력 폼), 비용 표시 없음 → M4.

---

## 5.10 M4 — 다듬기 (비용 카운터 + 안정화) (구현 완료)

- **단가표 비용 카운터**: `webview-ui/src/pricing.ts`에 첨부 7모델 단가($/1M 토큰) 내장. 토큰×단가로 USD 추정.
  - **OpenRouter 자유 에이전트**: 각 행에 `토큰 · $비용` 표시.
  - **민원 파이프라인**: 역할별 토큰 누적(프로토콜 `ComplaintRoleInfo.inputTokens/outputTokens` 추가, 서버에서 집계) → 모달에 **누적 토큰 + 예상 비용(총)** 및 **단계별 토큰·비용** 표시.
  - 검산: 280k 토큰(역할별 50k/20k×4) → $0.0801, 수동 계산 일치.
- **안정화 / 에러 표시**: OpenRouter 에이전트 실패 시 행에 `⚠ 오류` 표시. 민원은 최종 `❌ 오류` 배너 + 오류 메시지.
- **캐릭터 라운지 휴식**(M3.5 후속): 작업 중 좌측 책상, 완료 시 우측 라운지 소파로 이동해 휴식.
- **검증**: 실브라우저 5/5(에이전트 비용·민원 총비용·단계별 비용·에러 없음), check-types + 전체 lint + asyncapi validate/drift 통과.
- **미구현(선택)**: 스트리밍 토큰 라이브 라벨, 머리 위 떠다니는 ✓ 배지(라운지 휴식으로 대체), 모드 B 협업.

---

## 6. 리스크 / 주의점

| 리스크                                                   | 대응                                                                                                  |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 이미지의 모델 ID 일부가 OpenRouter에 실제로 없을 수 있음 | 커스텀 ID 입력 허용 + 호출 실패 시 명확한 에러 표시. 실제 카탈로그는 `GET /api/v1/models`로 검증 가능 |
| API 키 보안                                              | 서버 메모리/로컬 파일만. 브라우저로 키 회신 금지. `.gitignore`에 `openrouter.json` 보장               |
| 비용 폭주                                                | 동시성·턴 수·최대 토큰 상한. 기본은 모드 A(필요 시에만 호출). 앰비언트 모드는 옵트인                  |
| AsyncAPI drift CI 실패                                   | yaml 수정 시 반드시 `asyncapi:generate` 후 커밋                                                       |
| ESLint 픽셀 룰(색상/그림자/폰트) PR 차단                 | UI는 `constants.ts`/CSS 변수만 사용                                                                   |
| 기존 Claude 경로 회귀                                    | provider/엔진을 **추가만** 하고 기존 파일 비수정. 토글로 둘 다 공존                                   |
| strict layering                                          | `core`는 무의존, 엔진은 `server`에만, UI는 `core`만 의존 — 위반 금지                                  |

---

## 7. 확정된 결정 (2026-06-26)

1. ✅ **동작 모드**: 모드 A (작업 지시형). 작업을 주면 각자 일하고 끝나면 대기.
2. ✅ **도구 실행**: 없음. "일하는 모습"만 시각화 (안전).
3. ✅ **모델 목록**: 첨부 7종 프리셋 + 커스텀 OpenRouter ID 입력 허용.
4. ⏳ **OpenRouter 키**: 사용자가 직접 발급해 입력 (서버 로컬 `~/.pixel-agents/openrouter.json`에만 저장). M1에서는 임시로 `OPENROUTER_API_KEY` 환경변수 사용 가능.

→ 핵심 결정 확정됨. M1(뼈대 + 단일 에이전트)부터 구현 착수 가능.

---

## 8. 파일 변경 요약 (예정)

```
신규:
  server/src/providers/openrouter/openRouterClient.ts
  server/src/providers/openrouter/openRouterEngine.ts
  server/src/providers/openrouter/openrouter.ts
  server/src/providers/openrouter/constants.ts
  webview-ui/src/components/OpenRouterPanel.tsx
  ~/.pixel-agents/openrouter.json        (런타임 생성)

수정 (최소):
  server/src/cli.ts                      엔진 인스턴스화/배선
  server/src/providers/index.ts          provider 등록
  server/src/clientMessageHandler.ts     신규 ClientMessage 처리
  core/asyncapi.yaml                     메시지 변형 추가
  core/src/messages.ts                   (자동 생성)
  webview-ui/src/components/SettingsModal.tsx  패널 진입점
  webview-ui/src/hooks/useExtensionMessages.ts 신규 ServerMessage 반영

무수정 (재사용):
  webview-ui/src/office/**               렌더러/FSM/스프라이트 전부
  server/src/providers/hook/claude/**    Claude 경로 보존
  트랜스포트 / 레이아웃 / 영속화 코어
```
