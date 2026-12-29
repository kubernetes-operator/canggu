"""인증 API: 로그인 + 현재 사용자."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from app.core import auth, page_policy
from app.db import crud

router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginBody(BaseModel):
    username: str
    password: str


@router.post("/login")
async def login(body: LoginBody) -> dict:
    user = await run_in_threadpool(crud.get_user, body.username)
    if user is None or not auth.verify_password(body.password, user.salt, user.pw_hash):
        raise HTTPException(401, "아이디 또는 비밀번호가 올바르지 않습니다")
    token = auth.create_token(user.username, user.role, user.scope_type, user.scope_ref, user.salt)
    return {
        "token": token,
        "user": {
            "username": user.username,
            "role": user.role,
            "scope_type": user.scope_type,
            "scope_ref": user.scope_ref,
        },
    }


class ChangePasswordBody(BaseModel):
    old_password: str
    new_password: str


@router.post("/change-password")
async def change_password(
    body: ChangePasswordBody, principal: auth.Principal = Depends(auth.require_user)
) -> dict:
    """로그인 사용자 본인 비밀번호 변경(현재 비밀번호 확인 후)."""
    if body.old_password == body.new_password or (principal.pending and len(body.new_password)<8):
        raise HTTPException(400,'8자 이상의 다른 비밀번호를 사용하세요')
    if len(body.new_password) < 6:
        raise HTTPException(400, "새 비밀번호는 6자 이상이어야 합니다")
    user = await run_in_threadpool(crud.get_user, principal.username)
    if user is None or not auth.verify_password(body.old_password, user.salt, user.pw_hash):
        raise HTTPException(403, "현재 비밀번호가 올바르지 않습니다")
    salt = auth.make_salt()
    if not await run_in_threadpool(crud.replace_password, principal.username, user.pw_hash,
                                   auth.hash_password(body.new_password,salt),salt):
        raise HTTPException(409,'비밀번호가 이미 변경되었습니다')
    return {"ok": True}


@router.get("/me")
async def me(principal: auth.Principal = Depends(auth.require_user)) -> dict:
    return {
        "username": principal.username,
        "role": principal.role,
        "scope_type": principal.scope_type,
        "scope_ref": principal.scope_ref,
    }


class CreateUserBody(BaseModel):
    username: str
    password: str
    role: str = "viewer"            # admin | viewer
    scope_type: str = "cluster"     # cluster | namespace
    pages: list[str] | None = None  # None: 기존 클라이언트 호환; 공통 UI는 명시적 목록을 보냄
    scope_ref: str = ""             # cluster: "<cluster_id>"(또는 전체="") · namespace: "<cluster_id>/<ns>"


@router.post("/users")
async def create_user(
    body: CreateUserBody, _: auth.Principal = Depends(auth.require_admin)
) -> dict:
    """웹 사용자 생성(admin 전용). role/scope 지정으로 전체·클러스터·네임스페이스 제한."""
    if body.role not in ("admin", "viewer") or body.scope_type not in ("cluster", "namespace"):
        raise HTTPException(400, "role/scope_type 값 오류")
    try:
        username = page_policy.normalize_username(body.username)
        pages = page_policy.normalize('canggu',body.role,body.pages)
    except ValueError as error:
        raise HTTPException(400,str(error)) from error
    if len(body.password) < 6:
        raise HTTPException(400,'비밀번호는 6자 이상이어야 합니다')
    if await run_in_threadpool(crud.get_user, username) is not None:
        raise HTTPException(409, "이미 존재하는 사용자")
    salt = auth.make_salt()
    await run_in_threadpool(
        crud.create_user, username, auth.hash_password(body.password, salt), salt,
        body.role, body.scope_type, body.scope_ref, pages,
    )
    return {"ok": True, "username": username, "role": body.role,
            "scope_type": body.scope_type, "scope_ref": body.scope_ref}


@router.get("/users")
async def list_users(_: auth.Principal = Depends(auth.require_admin)) -> list[dict]:
    users = await run_in_threadpool(crud.list_users)
    return [{"username": u.username, "role": u.role, "scope_type": u.scope_type,
             "scope_ref": u.scope_ref, "pages": await run_in_threadpool(crud.get_user_pages,u.username)} for u in users]


class UpdateUserBody(BaseModel):
    password: str | None = None
    role: str | None = None
    scope_type: str | None = None
    scope_ref: str | None = None
    pages: list[str] | None = None


@router.patch("/users/{username}")
async def update_user(
    username: str, body: UpdateUserBody, _: auth.Principal = Depends(auth.require_admin)
) -> dict:
    target = await run_in_threadpool(crud.get_user, username)
    if target is None:
        raise HTTPException(404, "사용자 없음")
    if body.role is not None and body.role not in ("admin", "viewer"):
        raise HTTPException(400, "role 값 오류")
    # 마지막 admin 을 viewer 로 강등 방지(lockout).
    if body.role == "viewer" and target.role == "admin":
        if await run_in_threadpool(crud.count_admins) <= 1:
            raise HTTPException(409, "마지막 admin 은 강등할 수 없습니다")
    try:
        pages = page_policy.normalize('canggu',body.role or target.role,body.pages)
    except ValueError as error:
        raise HTTPException(400,str(error)) from error
    pw_hash = salt = None
    if body.password:
        salt = auth.make_salt()
        pw_hash = auth.hash_password(body.password, salt)
    await run_in_threadpool(
        crud.update_user, username, role=body.role, scope_type=body.scope_type,
        scope_ref=body.scope_ref, pw_hash=pw_hash, salt=salt, pages=pages,
    )
    return {"ok": True, "username": username}


@router.delete("/users/{username}")
async def delete_user(
    username: str, principal: auth.Principal = Depends(auth.require_admin)
) -> dict:
    if username == principal.username:
        raise HTTPException(400, "자기 자신은 삭제할 수 없습니다")
    target = await run_in_threadpool(crud.get_user, username)
    if target is None:
        raise HTTPException(404, "사용자 없음")
    if target.role == "admin" and await run_in_threadpool(crud.count_admins) <= 1:
        raise HTTPException(409, "마지막 admin 은 삭제할 수 없습니다")
    await run_in_threadpool(crud.delete_user, username)
    return {"ok": True, "deleted": username}


@router.get('/ui/session')
async def ui_session(principal: auth.Principal = Depends(auth.require_user)) -> dict:
    if principal.pending:
        return {'username':principal.username,'mustChangePassword':True}
    return {'username':principal.username,'role':principal.role,
            'pages':page_policy.effective('canggu',principal.role,principal.pages),
            'availablePages':page_policy.PAGES['canggu'],
            'canManageUsers':principal.is_admin,'passwordMinLength':6}


class ConfirmedPasswordBody(BaseModel):
    current_password: str
    new_password: str
    confirm_password: str


@router.post('/ui/password')
async def ui_password(body: ConfirmedPasswordBody, principal: auth.Principal = Depends(auth.require_user)) -> dict:
    if body.new_password != body.confirm_password:
        raise HTTPException(400,'새 비밀번호가 일치하지 않습니다')
    return await change_password(ChangePasswordBody(old_password=body.current_password,new_password=body.new_password),principal)
