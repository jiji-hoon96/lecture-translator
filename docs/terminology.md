# 개발 강의 자막의 용어 처리 기준

영어 개발 강의를 한국어 자막으로 옮길 때 어떤 용어를 영어로 두고, 어떤 용어를 한글 음차로 적고, 어떤 용어를 우리말로 옮길지 정한 문서다. `glossary.json`(456개)이 이 기준을 적용한 결과이고, `lib/translator.js` 의 지시문이 같은 기준을 모델에 전한다.

## 확장이 쓰는 방식

- 설정의 「개발 용어 표기」 기본값은 **균형**이다. 코드 이름과 제품 이름만 영어로 두고, 한국 개발자가 그렇게 말하는 외래어는 한글로, 나머지는 우리말로 옮긴다. 「영어 많이」와 「우리말 많이」를 고를 수 있다.
- 용어집 전체를 보내지 않는다. 번역할 문장(실시간이면 그 문장과 직전 자막, 자막 파일이면 12문장 묶음)에 실제로 나온 용어만 `english → 표기` 쌍으로 최대 40개 넣는다. 문장에 실제로 나온 용어만 쌍으로 주는 방식이 번역 품질이 가장 좋았다는 연구(DuTerm 2025)를 따랐다.
- 지시문에 사용자가 고친 예문 하나를 넣는다(topic, intent, confidence, escalate, routing).
- 지시문을 바꾸면 `PROMPT_VERSION` 을 올린다. 미리 번역해 둔 강의 캐시가 이 값과 용어 표기 방식으로 갈려서, 바꾼 뒤에는 다시 번역된다.
- 음성 인식(Whisper, Deepgram)에는 값이 영어인 항목(코드 이름, 약어)만 최대 60개 넘긴다. Whisper 의 initial_prompt 는 길면 앞부분이 잘린다.
- 「context (react)」처럼 괄호로 뜻을 가른 항목은 문장이나 강의 주제에 괄호 안의 말이 있을 때만 쓴다.

## 세 가지 분류

| 분류 | 대상 | 예 |
|---|---|---|
| 원문 유지 | 코드 식별자, 제품·라이브러리 이름, 대문자 약어, API 매개변수 이름 | API, LLM, JSON, RAG, MCP, React, useEffect, props, temperature, LCP |
| 한글 음차 | 개발자가 실제로 한글 발음으로 말하는 외래어 | 라우팅, 캐시, 프롬프트, 컴포넌트, 에이전트, 토큰, 임베딩, 파이프라인, 워크플로 |
| 번역 | 일상어, 우리말이 자연스러운 말 | 지연 시간, 처리량, 의도, 신뢰도, 사람에게 넘기다, 비용, 복잡도, 주제, 부수 효과, 환각, 도구 호출 |

판정 순서: 입력하는 문자열이나 고유명사, 대문자 약어이면 원문 유지. 우리말로 바로 통하면 번역. 우리말이 어색하고 음차가 널리 쓰이면 한글 음차. 어느 쪽도 낯설면 원문 유지.

- 일상 영어(topic, intent, confidence, cost, escalate)는 개발 강의에 나와도 늘 번역한다.
- 「한국어(English)」 병기는 자막에서 기본으로 쓰지 않는다. 한국어 자막은 한 줄 16자 안팎이라(넷플릭스 한국어 자막 가이드) 병기하면 줄이 넘친다. 그래서 용어집 값에는 괄호를 넣지 않았다.
- 영어 뒤 조사는 영어 발음 기준으로 붙인다(LLM이, API를).

출처가 갈리면 사용자가 든 예, 그다음 쿠버네티스·React·MDN 이 일치하는 표기, 그다음 한국 개발자의 입말 순으로 따른다. Google 머신러닝 용어집 한국어판은 기계 번역 오역(temperature 를 「기온」)이 섞여 있어 위와 맞을 때만 참고했다.

## 참고한 기준

- 쿠버네티스 한글화 가이드(https://kubernetes.io/ko/docs/contribute/localization_ko/): 우리말, 한자어·외래어, 한영 병기, 영어 순으로 고르되 자연스럽지 않은 말은 무리하게 쓰지 않는다. 병기는 처음 나올 때 한 번.
- React 한국어 문서 용어집(https://github.com/reactjs/ko.react.dev/blob/main/wiki/translate-glossary.md): 컴포넌트, 렌더링, 생명주기, 코드 분할, 의존성. 본문은 State, Effect, Context 를 영어로 둔다.
- MDN 한국어 번역 지침(https://github.com/mdn/translated-content/blob/main/docs/ko/guides/glossary-guide.md): 브랜드 이름은 번역하지 않고, 괄호 병기를 지양한다.
- Microsoft 한국어 스타일 가이드: 제품 이름은 번역하지 않고 기능 이름은 번역한다. 단어 대 단어 번역을 피한다. 약어는 「약어(풀이)」 순서.
- Mozilla 한국어 스타일 가이드(https://mozilla-l10n.github.io/styleguides/ko/): 개발 용어는 개발자가 쓰는 말을 따른다.
- 넷플릭스 한국어 자막 가이드(https://partnerhelp.netflixstudios.com/hc/en-us/articles/216001127): 외국어는 가능하면 번역하고, 정확한 번역이 없을 때 음차한다.
- Koreabulary-LLM(https://github.com/11mLLM/Koreabulary-LLM): 프롬프트, 퓨샷, 생각의 사슬, 프롬프트 주입.
- DeepL 용어집과 custom instructions, Google Cloud Translation 용어집, Microsoft Custom Translator 사전: 모두 용어 쌍을 고정하는 방식이다. Microsoft 는 동사와 형용사는 문맥에 따라 달라지니 복합 명사에만 쓰라고 권한다. 이 용어집도 주로 명사를 담았다.
- LLM 용어 제약 번역 연구(https://arxiv.org/abs/2310.14451 , https://arxiv.org/html/2511.07461v1): 문장에 나온 용어만 쌍으로 넣는 것이 가장 좋았고, 문맥과 무관한 용어를 강제하면 자연스러움이 떨어졌다.

## 기존 용어집에서 바꾼 것

| 키 | 기존 | 새 값 | 이유 |
|---|---|---|---|
| server-side rendering | 서버 사이드 렌더링(SSR) | 서버 사이드 렌더링 | 값에 괄호가 있으면 매번 병기된다 |
| pull request | 풀 리퀘스트(PR) | PR | 같은 이유, 입말 |
| side effect | 사이드 이펙트 | 부수 효과 | 우리말 우선 |
| code splitting | 코드 스플리팅 | 코드 분할 | React 공식 용어집 |
| repository | 리포지토리 | 저장소 | 누구나 아는 우리말 |
| mock | 모킹 | 목 객체 | mock 은 명사 |
| linting | 린팅 | 린트 검사 | 뜻이 분명함 |
| type annotation | 타입 어노테이션 | 타입 표기 | 우리말로 통함 |
| fallback | 폴백 | 대체 수단 | React 「대체 UI」 |

## 확인하지 못한 것

- 새 용어집과 지시문으로 실제 강의 번역의 영어 잔존 단어가 얼마나 줄었는지는 실제 모델로 돌려 보지 않았다.
- 에이전트 패턴 이름(프롬프트 체이닝, 병렬화, 오케스트레이터-워커, 평가자-최적화기)의 공식 한국어 번역은 찾지 못해 입말을 따랐다.
- 「데드락이 입말에서 우세」 같은 판단은 빈도를 잰 근거가 없다.
