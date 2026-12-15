import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from analysis.app import create_app
from analysis.config import Settings
from analysis.sign import sign_request

SECRET = "test-secret"


@pytest.fixture
def app(tmp_path):
    return create_app(Settings(secret=SECRET, data_dir=tmp_path, mask_key="mask"))


@pytest.fixture
def client(app):
    return TestClient(app)


def test_healthz_unsigned(client):
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json() == {"ok": True}


def test_unsigned_route_401(client):
    res = client.post("/runs", content=b"{}")
    assert res.status_code == 401
    body = res.json()
    assert body["code"] == "bad_signature"
    assert body["permanent"] is True
    assert isinstance(body["message"], str)


def test_wrong_secret_401(client):
    headers = sign_request("wrong", "POST", "/runs", b"{}")
    assert client.post("/runs", content=b"{}", headers=headers).status_code == 401


def test_signed_request_reaches_route_with_body_intact(app, client):
    @app.post("/echo")
    async def echo(request: Request):
        return {"body": (await request.body()).decode()}

    body = b'{"a":1}'
    headers = sign_request(SECRET, "POST", "/echo", body)
    res = client.post("/echo?x=1", content=body, headers=headers)
    assert res.status_code == 200
    assert res.json() == {"body": '{"a":1}'}
