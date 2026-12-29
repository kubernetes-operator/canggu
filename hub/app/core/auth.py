"""인증: 표준 라이브러리만 사용하는 서명 세션 토큰 + 비밀번호 해시 + FastAPI 의존성.

외부 JWT/OIDC 의존성 없이 HMAC-SHA256 서명 토큰을 쓴다(Phase 3 최소 구현).
OIDC 연동은 향후. 비밀번호는 pbkdf2_hmac 로 솔트 해싱.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from dataclasses import dataclass

from fastapi import Depends, Header, HTTPException, Request
from app.core import page_policy

from app.config import get_settings

_PBKDF2_ITERS = 200_000


# ── 비밀번호 ─────────────────────────────────────────────────────────────────
def make_salt() -> str:
    return secrets.token_hex(16)


def hash_password(password: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), _PBKDF2_ITERS).hex()


def verify_password(password: str, salt: str, expected_hash: str) -> bool:
    return hmac.compare_digest(hash_password(password, salt), expected_hash)


# ── 토큰 (HMAC 서명) ─────────────────────────────────────────────────────────
def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def create_token(username: str, role: str, scope_type: str, scope_ref: str, salt: str = '') -> str:
    s = get_settings()
    payload = {
        "sub": username,
        "revision": hashlib.sha256(salt.encode()).hexdigest() if salt else "",
        "role": role,
        "scope_type": scope_type,
        "scope_ref": scope_ref,
        "exp": int(time.time()) + s.session_ttl_seconds,
    }
    body = _b64e(json.dumps(payload, separators=(",", ":")).encode())
    sig = _b64e(hmac.new(s.jwt_secret.encode(), body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}"


@dataclass
class Principal:
    username: str
    role: str
    scope_type: str
    scope_ref: str
    pages: list[str] | None = None
    revision: str = ""
    pending: bool = False

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"


def verify_token(token: str) -> Principal | None:
    s = get_settings()
    try:
        body, sig = token.split(".", 1)
        expected = _b64e(hmac.new(s.jwt_secret.encode(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, expected):
            return None
        payload = json.loads(_b64d(body))
        if payload.get("exp", 0) < int(time.time()):
            return None
        return Principal(
            username=payload["sub"],
            revision=payload.get("revision", ""),
            role=payload.get("role", "viewer"),
            scope_type=payload.get("scope_type", "cluster"),
            scope_ref=payload.get("scope_ref", ""),
        )
    except Exception:  # noqa: BLE001
        return None


# ── FastAPI 의존성 ───────────────────────────────────────────────────────────
def _principal_from_header(authorization: str | None) -> Principal | None:
    if not authorization or not authorization.lower().startswith("bearer "):
        return None
    return verify_token(authorization[7:])


def current_principal(principal: Principal) -> Principal | None:
    """계정 삭제/역할·페이지 변경은 기존 토큰에도 즉시 반영한다."""
    from app.db import crud
    state = crud.first_login(principal.username)
    user = crud.get_user(principal.username)
    if user is None:
        return None
    if state or principal.revision:
        if principal.revision != hashlib.sha256(user.salt.encode()).hexdigest():
            return None
    return Principal(user.username,user.role,user.scope_type,user.scope_ref,crud.get_user_pages(user.username),
                     principal.revision, bool(state and state.pending))


def required_page(path: str) -> str | None:
    """HTTP 페이지 권한 매핑. 공유 선택기와 자기 계정 API는 항상 허용한다."""
    if path.startswith('/api/auth/'):
        return 'users' if '/users' in path else 'settings'
    if path.rstrip('/') == '/api/clusters':
        return None
    if path.startswith('/api/rules'):
        return 'operations'
    if path.startswith('/api/commands'):
        return 'activity'
    if '/velero' in path:
        return 'backup'
    if '/kubeconfig' in path:
        return 'access'
    if path.endswith(('/events','/mode-events')):
        return 'activity'
    if '/issues' in path or path.endswith(('/mode','/freeze','/operating')) or '/patch' in path:
        return 'operations'
    if path.endswith(('/dashboard','/summary')):
        return 'overview'
    if path.endswith(('/namespaces','/namespace-modes','/pods','/workloads','/services','/storage','/routes')):
        return 'resources'
    return 'unclassified'


def require_user(authorization: str | None = Header(default=None), request: Request = None) -> Principal:
    s = get_settings()
    if not s.auth_enabled:
        return Principal("dev", "admin", "cluster", "")  # dev 우회
    p = _principal_from_header(authorization)
    if p is None:
        raise HTTPException(401, "인증 필요")
    p = current_principal(p)
    if p is None:
        raise HTTPException(401, '계정이 존재하지 않습니다')
    if p.pending and (request is None or (request.method,request.url.path) not in {
        ('GET','/api/auth/ui/session'), ('POST','/api/auth/ui/password')
    }):
        raise HTTPException(403, 'PASSWORD_CHANGE_REQUIRED')
    page = required_page(request.url.path) if request is not None else None
    if page is not None and not page_policy.allowed('canggu',p.role,p.pages,page):
        raise HTTPException(403, '이 페이지에 대한 권한이 없습니다')
    return p


def require_admin(principal: Principal = Depends(require_user)) -> Principal:
    if not principal.is_admin:
        raise HTTPException(403, "admin 권한 필요")
    return principal
