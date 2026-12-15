from analysis.sign import sign_request, verify_request

SECRET = "test-secret"
TS = 1700000000000
VECTOR = "d145f6f58e676b7fafdd4e69fe44aac3302caf4a886a6b90fad9d412a62f63e3"


def test_vector():
    headers = sign_request(SECRET, "POST", "/runs", b'{"a":1}', now_ms=TS)
    assert headers == {"x-nrvo-ts": str(TS), "x-nrvo-sig": VECTOR}
    assert verify_request(SECRET, "POST", "/runs", b'{"a":1}', headers, now_ms=TS)


def test_verify_accepts_edge_of_window():
    headers = sign_request(SECRET, "POST", "/runs", b"", now_ms=TS)
    assert verify_request(SECRET, "POST", "/runs", b"", headers, now_ms=TS + 300_000)


def test_verify_rejects_old_timestamp():
    headers = sign_request(SECRET, "POST", "/runs", b"{}", now_ms=TS)
    assert not verify_request(SECRET, "POST", "/runs", b"{}", headers, now_ms=TS + 301_000)
    assert not verify_request(SECRET, "POST", "/runs", b"{}", headers, now_ms=TS - 301_000)


def test_verify_rejects_tampered_body():
    headers = sign_request(SECRET, "POST", "/runs", b'{"a":1}', now_ms=TS)
    assert not verify_request(SECRET, "POST", "/runs", b'{"a":2}', headers, now_ms=TS)


def test_verify_rejects_wrong_path_method_secret_and_missing_headers():
    headers = sign_request(SECRET, "POST", "/runs", b"", now_ms=TS)
    assert not verify_request(SECRET, "POST", "/other", b"", headers, now_ms=TS)
    assert not verify_request(SECRET, "GET", "/runs", b"", headers, now_ms=TS)
    assert not verify_request("other", "POST", "/runs", b"", headers, now_ms=TS)
    assert not verify_request(SECRET, "POST", "/runs", b"", {}, now_ms=TS)
