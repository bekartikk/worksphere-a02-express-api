"""Cross-language Node.js <-> Python HMAC-SHA256 signing interoperability tests."""

from __future__ import annotations

import base64
import json
import subprocess
from pathlib import Path

import httpx
import pytest

from worksphere_analytics import ProjectRecord
from worksphere_analytics.api import (
    InMemoryAnalyticsRepository,
    InMemoryNonceReplayStore,
    ServiceAuthError,
    ServiceAuthSettings,
    create_app,
    decode_analytics_signing_key,
    sign_service_context,
    verify_service_context_token,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURE_PATH = REPO_ROOT / "tests" / "fixtures" / "analytics-signing-parity.fixture.json"
NODE_SIGNING_PATH = REPO_ROOT / "backend" / "src" / "analytics" / "signing.js"


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _load_fixture() -> dict:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def _node_sign(fixture: dict) -> str:
    script = """
import { pathToFileURL } from "node:url";
const [signingPath, rawFixture] = process.argv.slice(1);
const fixture = JSON.parse(rawFixture);
const { signAnalyticsServiceContext } = await import(pathToFileURL(signingPath).href);
const token = signAnalyticsServiceContext({
  keyId: fixture.key_id,
  signingKey: fixture.signing_key_b64url,
  actorUserId: fixture.actor_user_id,
  sessionTokenHash: fixture.session_token_hash,
  organizationId: fixture.organization_id,
  role: fixture.role,
  issuer: fixture.issuer,
  audience: fixture.audience,
  issuedAtSeconds: fixture.issued_at,
  ttlSeconds: fixture.ttl_seconds,
  nonceHex: fixture.nonce,
});
process.stdout.write(token);
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script, str(NODE_SIGNING_PATH), json.dumps(fixture)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def test_node_and_python_produce_byte_identical_service_tokens_and_canonical_claims() -> None:
    fixture = _load_fixture()
    key_bytes = decode_analytics_signing_key(fixture["signing_key_b64url"])
    node_token = _node_sign(fixture)
    python_token = sign_service_context(
        key_id=fixture["key_id"],
        signing_key=key_bytes,
        actor_user_id=fixture["actor_user_id"],
        organization_id=fixture["organization_id"],
        role=fixture["role"],
        session_token_hash=fixture["session_token_hash"],
        issuer=fixture["issuer"],
        audience=fixture["audience"],
        issued_at=fixture["issued_at"],
        ttl_seconds=fixture["ttl_seconds"],
        nonce=fixture["nonce"],
    )

    assert node_token == python_token

    payload_seg, _ = node_token.split(".")
    padded = payload_seg + "=" * (-len(payload_seg) % 4)
    raw_json = base64.urlsafe_b64decode(padded).decode("utf-8")
    claims = json.loads(raw_json)
    assert list(claims.keys()) == sorted(claims.keys())
    assert raw_json == json.dumps(claims, separators=(",", ":"), sort_keys=True)

    settings = ServiceAuthSettings(
        issuer=fixture["issuer"],
        audience=fixture["audience"],
        signing_keys={fixture["key_id"]: key_bytes},
        clock_skew_seconds=30,
        max_token_ttl_seconds=300,
    )
    verified = verify_service_context_token(
        node_token,
        settings=settings,
        replay_store=InMemoryNonceReplayStore(),
        now_fn=lambda: float(fixture["issued_at"]),
    )
    assert verified.actor_user_id == fixture["actor_user_id"]
    assert verified.organization_id == fixture["organization_id"]
    assert verified.role == fixture["role"]
    assert verified.session_token_hash == fixture["session_token_hash"]
    assert fixture["session_token_hash"] not in repr(verified)


@pytest.mark.anyio
async def test_node_signed_token_authenticates_fastapi_and_tampered_variants_fail_401() -> None:
    fixture = _load_fixture()
    key_bytes = decode_analytics_signing_key(fixture["signing_key_b64url"])
    node_token = _node_sign(fixture)

    app = create_app(
        auth_settings=ServiceAuthSettings(
            issuer=fixture["issuer"],
            audience=fixture["audience"],
            signing_keys={fixture["key_id"]: key_bytes},
        ),
        replay_store=InMemoryNonceReplayStore(),
        repository=InMemoryAnalyticsRepository(
            projects=[
                ProjectRecord(
                    project_id="33333333-3333-4333-8333-333333333331",
                    organization_id=fixture["organization_id"],
                    name="Parity Org",
                )
            ],
            tasks=[],
        ),
        now_fn=lambda: float(fixture["issued_at"]),
    )

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://testserver",
    ) as client:
        ok = await client.get(
            "/api/v1/analytics/overview",
            headers={"Authorization": f"Bearer {node_token}"},
        )
        assert ok.status_code == 200
        assert ok.json()["organization_id"] == fixture["organization_id"]
        assert fixture["session_token_hash"] not in ok.text

        payload_seg, mac_seg = node_token.split(".")
        padded = payload_seg + "=" * (-len(payload_seg) % 4)
        base_claims = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))

        # Tampered claims signed with dummy signature OR unsigned mutation must return 401
        mutated_claims = dict(base_claims, organization_id="22222222-2222-4222-8222-222222222222")
        mutated_seg = base64.urlsafe_b64encode(
            json.dumps(mutated_claims, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ).rstrip(b"=").decode("ascii")
        tampered_payload_tok = f"{mutated_seg}.{mac_seg}"

        bad_sig_char = "A" if mac_seg[0] != "A" else "B"
        tampered_sig_tok = f"{payload_seg}.{bad_sig_char}{mac_seg[1:]}"

        tampered_time_tok = _node_sign(dict(fixture, issued_at=fixture["issued_at"] - 120))
        tampered_iss_tok = _node_sign(dict(fixture, issuer="rogue-issuer", nonce="a" * 64))
        tampered_aud_tok = _node_sign(dict(fixture, audience="rogue-audience", nonce="b" * 64))
        tampered_kid_tok = _node_sign(dict(fixture, key_id="unknown-key-id", nonce="c" * 64))

        for bad_tok in (
            tampered_payload_tok,
            tampered_sig_tok,
            tampered_time_tok,
            tampered_iss_tok,
            tampered_aud_tok,
            tampered_kid_tok,
        ):
            resp = await client.get(
                "/api/v1/analytics/overview",
                headers={"Authorization": f"Bearer {bad_tok}"},
            )
            assert resp.status_code == 401

        with pytest.raises(ServiceAuthError):
            verify_service_context_token(
                tampered_sig_tok,
                settings=ServiceAuthSettings(
                    issuer=fixture["issuer"],
                    audience=fixture["audience"],
                    signing_keys={fixture["key_id"]: key_bytes},
                ),
                replay_store=InMemoryNonceReplayStore(),
                now_fn=lambda: float(fixture["issued_at"]),
            )
