"""새 페이지 권한의 HTTP/WS 강제와 기존 계정 보존. 운영 DB는 사용하지 않는다."""
from types import SimpleNamespace
import asyncio

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api import auth as routes
from app.api import live
from app.core import auth, page_policy
from app.db import crud, session
from app.db.models import Base, User, UserPageGrant
from app.agentlink.manager import hub


@pytest.fixture
def setup(monkeypatch):
    engine=create_engine('sqlite://',connect_args={'check_same_thread':False},poolclass=StaticPool)
    factory=sessionmaker(bind=engine,expire_on_commit=False)
    Base.metadata.create_all(engine)
    monkeypatch.setattr(crud,'SessionLocal',factory)
    monkeypatch.setattr(session,'SessionLocal',factory)
    monkeypatch.setattr(session,'engine',engine)
    monkeypatch.setattr(auth,'get_settings',lambda:SimpleNamespace(auth_enabled=True,jwt_secret='page-test-only',session_ttl_seconds=3600))
    for username,role in [('owner','admin'),('reader','viewer')]:
        salt=auth.make_salt()
        with factory() as db:
            db.add(User(username=username,pw_hash=auth.hash_password('current-test-123',salt),salt=salt,role=role))
            db.commit()
    app=FastAPI();app.include_router(routes.router);app.include_router(live.router)
    @app.get('/api/clusters/demo/pods')
    def pods(p=Depends(auth.require_user)):
        return {'username':p.username,'items':[]}
    @app.get('/api/clusters/demo/events')
    def events(p=Depends(auth.require_user)):
        return []
    client=TestClient(app)
    def token(username,role):return auth.create_token(username,role,'cluster','')
    yield client,factory,token
    hub.frontend.clear();engine.dispose()


def headers(token):return {'Authorization':'Bearer '+token}


def test_create_explicit_pages_and_enforce_http(setup):
    client,factory,token=setup
    response=client.post('/api/auth/users',headers=headers(token('owner','admin')),json={'username':'limited','password':'new-test-123','role':'viewer','pages':['resources']})
    assert response.status_code==200,response.text
    def sign_in(password):
        return client.post('/api/auth/login',json={'username':'limited','password':password}).json()['token']
    pending=sign_in('new-test-123')
    assert client.get('/api/clusters/demo/pods',headers=headers(pending)).status_code==403
    assert client.post('/api/auth/ui/password',headers=headers(pending),json={
        'current_password':'new-test-123','new_password':'changed-test-123','confirm_password':'changed-test-123'}).status_code==200
    assert client.get('/api/clusters/demo/pods',headers=headers(pending)).status_code==401
    user_token=sign_in('changed-test-123')
    assert client.get('/api/clusters/demo/pods',headers=headers(user_token)).status_code==200
    assert client.get('/api/clusters/demo/events',headers=headers(user_token)).status_code==403
    assert client.get('/api/auth/users',headers=headers(user_token)).status_code==403
    info=client.get('/api/auth/ui/session',headers=headers(user_token)).json()
    assert set(info['pages'])=={'resources','settings'}
    with factory() as db:
        assert db.get(UserPageGrant,'limited').pages==['resources']
        assert db.get(User,'limited').pw_hash!='new-test-123'


def test_no_pages_denies_data_but_preserves_own_settings(setup):
    client,_,token=setup
    crud.update_user('reader',pages=[])
    assert client.get('/api/clusters/demo/pods',headers=headers(token('reader','viewer'))).status_code==403
    assert client.get('/api/auth/ui/session',headers=headers(token('reader','viewer'))).status_code==200


def test_role_and_grant_changes_apply_to_existing_token(setup):
    client,_,token=setup
    stale=token('owner','admin')
    crud.update_user('owner',role='viewer',pages=['resources'])
    assert client.get('/api/auth/users',headers=headers(stale)).status_code==403
    assert client.get('/api/clusters/demo/pods',headers=headers(stale)).status_code==200
    crud.update_user('owner',pages=[])
    assert client.get('/api/clusters/demo/pods',headers=headers(stale)).status_code==403
    crud.delete_user('owner')
    assert client.get('/api/auth/ui/session',headers=headers(stale)).status_code==401


@pytest.mark.parametrize('pages',[['unknown'],['users'],['resources','../users']])
def test_invalid_page_assignments_do_not_create_user(setup,pages):
    client,_,token=setup
    result=client.post('/api/auth/users',headers=headers(token('owner','admin')),json={'username':'invalid','password':'new-test-123','role':'viewer','pages':pages})
    assert result.status_code==400
    assert crud.get_user('invalid') is None


def test_viewer_cannot_create_accounts_or_grant_self_permissions(setup):
    client,_,token=setup
    h=headers(token('reader','viewer'))
    assert client.post('/api/auth/users',headers=h,json={'username':'other','password':'new-test-123','role':'admin'}).status_code==403
    assert client.patch('/api/auth/users/reader',headers=h,json={'role':'admin','pages':['users']}).status_code==403


def test_confirmed_password_rejects_mismatch_and_current_password(setup):
    client,_,token=setup;h=headers(token('owner','admin'))
    body={'current_password':'current-test-123','new_password':'new-test-123','confirm_password':'different'}
    assert client.post('/api/auth/ui/password',headers=h,json=body).status_code==400
    user=crud.get_user('owner');assert auth.verify_password('current-test-123',user.salt,user.pw_hash)
    body['confirm_password']=body['new_password'];body['current_password']='wrong'
    assert client.post('/api/auth/ui/password',headers=h,json=body).status_code==403
    body['current_password']='current-test-123'
    assert client.post('/api/auth/ui/password',headers=h,json=body).status_code==200
    user=crud.get_user('owner');assert auth.verify_password('new-test-123',user.salt,user.pw_hash)


def test_legacy_account_and_additive_migration_preserve_hash(setup):
    client,factory,token=setup
    before=crud.get_user('reader').pw_hash
    Base.metadata.create_all(session.engine)
    assert crud.get_user('reader').pw_hash==before
    assert crud.get_user_pages('reader') is None
    assert client.get('/api/clusters/demo/pods',headers=headers(token('reader','viewer'))).status_code==200


def test_websocket_cannot_bypass_pages(setup):
    from starlette.websockets import WebSocketDisconnect
    client,_,token=setup
    crud.update_user('reader',pages=['resources'])
    with client.websocket_connect('/live/ws?token='+token('reader','viewer')) as ws:
        with pytest.raises(WebSocketDisconnect) as err:ws.receive_json()
        assert err.value.code==4403


def test_existing_websocket_permission_is_revoked(setup):
    _,_,token=setup
    class Socket:
        def __init__(self):self.sent=[];self.closed=None
        async def send_json(self,value):self.sent.append(value)
        async def close(self,code,reason):self.closed=code
    socket=Socket();principal=auth.verify_token(token('reader','viewer'))
    hub.frontend[socket]=principal
    crud.update_user('reader',pages=['resources'])
    asyncio.run(hub.broadcast_event({'kind':'test'}))
    assert socket.sent==[]
    assert socket.closed==4403
    assert socket not in hub.frontend


@pytest.mark.parametrize('name',['','  ','a/b','a\\b','a%2Fb'])
def test_invalid_account_name_cannot_create_an_unmanageable_user(setup,name):
    client,_,token=setup
    result=client.post('/api/auth/users',headers=headers(token('owner','admin')),json={'username':name,'password':'new-test-123','role':'viewer','pages':[]})
    assert result.status_code==400
    assert len(crud.list_users())==2


def test_last_administrator_cannot_be_demoted(setup):
    client,_,token=setup
    result=client.patch('/api/auth/users/owner',headers=headers(token('owner','admin')),json={'role':'viewer','pages':['resources']})
    assert result.status_code==409
    assert crud.get_user('owner').role=='admin'


def test_password_settings_requires_both_new_password_inputs(setup):
    client,_,token=setup
    result=client.post('/api/auth/ui/password',headers=headers(token('owner','admin')),json={'current_password':'current-test-123','new_password':'new-test-123'})
    assert result.status_code==422
