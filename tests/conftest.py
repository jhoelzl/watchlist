import pytest

import netsafe


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    """Tests never hit real DNS: every host resolves to a public address."""
    monkeypatch.setattr(netsafe, "resolve_ips", lambda host: ["93.184.216.34"])


def fake_http_session(monkeypatch, get):
    class FakeSession:
        def __init__(self):
            self.cookies = netsafe.requests.cookies.RequestsCookieJar()

        def get(self, url, **kwargs):
            return get(url, **kwargs)

    session = FakeSession()
    monkeypatch.setattr(netsafe, "_http_session", lambda: session)
    return session
