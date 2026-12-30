# canggu

@AGENTS.md

공통 규칙: `/ai/CLAUDE.md`(자동 적용) · 현재 상태: [docs/STATUS.md](docs/STATUS.md)

## 빠른 명령
- 검증: `make test`
- 로컬 개발(클러스터 불필요): `make up` / `make hub` / `make agent-mock` / `make web`
- 표준 검사: `/ai/scripts/hub check canggu`

## Claude 전용 주의
- 작업 기준 브랜치는 현재 `canggu-platform`이다(main은 first commit뿐). feature 브랜치는 `canggu-platform`에서 따고, `canggu-platform` push는 Argo CD 자동 배포로 이어지므로 건별 승인 후에만 한다.
