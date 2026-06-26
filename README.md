# 민원 처리 픽셀 에이전트 (minwon-pixel-agents)

> [pixel-agents](https://github.com/pixel-agents-hq/pixel-agents)를 포크해, **OpenRouter API로 임의의 LLM 모델을 픽셀 캐릭터에 붙여 움직이게** 하고, **한국어 민원(民願) 처리 워크플로**를 시각화하는 버전입니다.

픽셀 사무실에서 AI 에이전트가 각자 캐릭터가 되어 책상에 앉아 일합니다. 글을 쓸 땐 타이핑, 검토할 땐 읽기 애니메이션, 끝나면 자리에서 일어나 라운지로 가 쉽니다. 모든 화면은 **브라우저**에서 동작합니다(별도 VS Code 불필요).

---

## ✨ 이 포크가 추가한 것

- **OpenRouter 에이전트 엔진** — 브라우저에서 API 키만 넣으면 원하는 모델(예: `google/gemini-2.5-flash`, `mistralai/...`)을 캐릭터에 붙여 동시에 여러 명 실행. 키는 서버 로컬(`~/.pixel-agents/openrouter.json`)에만 저장.
- **민원 처리 파이프라인** — 민원 1건을 4단계로 처리하고, 검증 실패 시 자동 재시도:

  ```
  ① 분석·분류 → ② 분류 검증 ─(불합격: 재분류)─┐
                    │(합격)                      │
                    ▼                            ◄┘
  ③ 답변 생성 → ④ 답변 검증 ─(불합격: 재작성)─┐
                    │(합격)                    ◄┘
                    ▼
             [완료 / 검토필요 / 오류]
  ```

  - 검증자는 항상 생성자와 **다른 계열 모델**로 교차검증 (같은 모델은 같은 실수를 못 잡으니까)
  - 재시도 0~3회 설정, 단계별 모델 자유 변경
  - 4명의 역할 캐릭터가 단계별로 가동되고, 완료되면 라운지 소파로 이동해 휴식

- **비용/토큰 카운터** — 모델 단가표 기반으로 에이전트별·민원 건별 예상 비용($) 표시
- **진행 상황 패널** — 화면 우측에 현재 단계·검증 결과·최종 답변을 실시간 표시

> 설계·구현 과정은 [docs/openrouter-agents-plan.md](docs/openrouter-agents-plan.md)에 단계별(M1~M4)로 정리돼 있습니다.

---

## 🚀 실행 방법

```bash
git clone https://github.com/yonghwan86/minwon-pixel-agents.git
cd minwon-pixel-agents
npm install        # 루트 + server + webview-ui 일괄 설치
npm run build
node dist/cli.js --port 3100
```

1. 브라우저로 **http://127.0.0.1:3100** 접속
2. 하단 **AI Agents** → OpenRouter [API 키](https://openrouter.ai/keys) 입력 후 저장
3. **민원 처리** 버튼 → 단계별 모델 확인(원하면 변경) → **처리 시작**
4. 4명의 캐릭터가 분류 → 검증 → 답변 → 검증 순서로 일하는 모습을 확인

> 환경변수로도 실행 가능: `OPENROUTER_API_KEY`, `OPENROUTER_AGENTS="이름=모델, ..."`, `OPENROUTER_MAX_TURNS`, `OPENROUTER_MAX_CONCURRENT`.

### 기본 모델 배정 (변경 가능)

| 단계 | 역할      | 기본 모델                                  |
| ---- | --------- | ------------------------------------------ |
| ①    | 분석·분류 | `mistralai/mistral-small-3.2-24b-instruct` |
| ②    | 분류 검증 | `google/gemma-4-31b-it`                    |
| ③    | 답변 생성 | `qwen/qwen3.5-plus-02-15`                  |
| ④    | 답변 검증 | `nvidia/nemotron-3-super-120b-a12b`        |

> 속도가 중요하면 ③을 `google/gemini-2.5-flash`로 바꾸면 빨라집니다. 모델 ID는 실제 [OpenRouter 카탈로그](https://openrouter.ai/models)에 존재해야 합니다.

---

## 🏗 구조 (간단히)

기존 pixel-agents는 "에이전트의 행동 이벤트를 받아 픽셀 캐릭터로 그려주는 시각화 엔진"입니다. 그래서 **OpenRouter 에이전트의 진행 상태를 그 이벤트로 번역해 넣어주기만 하면** 기존 렌더러가 그대로 그려줍니다.

- 추가 코드는 전부 `server/src/providers/openrouter/`(엔진·민원 파이프라인·영속화)와 `webview-ui/src/components/`(패널 UI)에 가산적으로 들어갔고, **기존 Claude 경로는 수정하지 않았습니다.**
- 4-패키지 모노레포: `core/`(프로토콜) · `server/`(Fastify + 런타임) · `adapters/vscode/` · `webview-ui/`(React + Canvas).

---

## 📌 참고 / 한계

- 비용은 **추정치**입니다(OpenRouter 실제 청구는 캐시·할인 등으로 다를 수 있음).
- 실제 파일 생성·명령 실행은 하지 않습니다 — **"일하는 모습"을 시각화**하는 것이 목적입니다.
- API 키는 채팅·로그에 노출하지 마세요. 노출됐다면 즉시 폐기 후 재발급하세요.

---

## 🙏 출처 / 라이선스

- 원본: **[pixel-agents](https://github.com/pixel-agents-hq/pixel-agents)** by [pablodelucca](https://github.com/pablodelucca) (MIT)
- 캐릭터 스프라이트: **JIK-A-4, Metro City**
- 본 포크 역시 **MIT License**를 따릅니다. ([LICENSE](LICENSE))
