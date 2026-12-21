"""Offline tests: no AWS calls (botocore Stubber and mocks only)."""
import json
import pathlib
import sys
import types
from unittest import mock

import boto3
import pytest
from botocore.stub import Stubber

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

# psycopg2 / dotenv are not needed to exercise these code paths.
sys.modules.setdefault("psycopg2", types.SimpleNamespace(connect=mock.Mock()))
sys.modules.setdefault("dotenv", types.SimpleNamespace(load_dotenv=lambda *a, **k: None))

from src.utils import redshift_cluster_manager as mgr  # noqa: E402
from src.utils import redshift_connector as conn  # noqa: E402


def _client(service):
    return boto3.client(service, region_name="us-east-1",
                        aws_access_key_id="x", aws_secret_access_key="x")


def test_create_cluster_params_have_no_password_and_are_encrypted():
    params = mgr.build_create_cluster_params("c1")
    assert "MasterUserPassword" not in params
    assert params["ManageMasterPassword"] is True
    assert params["Encrypted"] is True
    assert params["PubliclyAccessible"] is False
    assert params["ClusterParameterGroupName"] == mgr.SSL_PARAMETER_GROUP


def test_create_cluster_params_accepted_by_botocore_validation():
    client = _client("redshift")
    with Stubber(client) as stub:
        stub.add_response("create_cluster", {}, mgr.build_create_cluster_params("c1"))
        client.create_cluster(**mgr.build_create_cluster_params("c1"))
        stub.assert_no_pending_responses()


def test_ssl_parameter_group_sets_require_ssl():
    client = _client("redshift")
    with Stubber(client) as stub:
        stub.add_response("create_cluster_parameter_group", {}, {
            "ParameterGroupName": mgr.SSL_PARAMETER_GROUP,
            "ParameterGroupFamily": "redshift-1.0",
            "Description": "Require SSL for sales analyst cluster"})
        stub.add_response("modify_cluster_parameter_group", {}, {
            "ParameterGroupName": mgr.SSL_PARAMETER_GROUP,
            "Parameters": [{"ParameterName": "require_ssl", "ParameterValue": "true"}]})
        mgr.ensure_ssl_parameter_group(client)
        stub.assert_no_pending_responses()


@pytest.fixture
def clean_env(monkeypatch):
    for k in ("REDSHIFT_PASSWORD", "REDSHIFT_SECRET_ARN", "REDSHIFT_CLUSTER_ID"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("REDSHIFT_HOST", "example.invalid")
    return monkeypatch


def test_connector_fails_without_configuration(clean_env):
    with mock.patch("boto3.client", side_effect=Exception("no aws")):
        with pytest.raises(RuntimeError, match="not configured"):
            conn.get_redshift_connection()


def test_connector_reads_secret_at_runtime(clean_env):
    clean_env.setenv("REDSHIFT_SECRET_ARN", "arn:aws:secretsmanager:us-east-1:123456789012:secret:s")
    sm = _client("secretsmanager")
    with Stubber(sm) as stub:
        stub.add_response("get_secret_value",
                          {"SecretString": json.dumps({"username": "admin", "password": "generated-pw"})},
                          {"SecretId": "arn:aws:secretsmanager:us-east-1:123456789012:secret:s"})
        with mock.patch("boto3.client", return_value=sm):
            assert conn._get_password() == "generated-pw"


def test_old_literal_absent_from_repo():
    needle = "Awsuser" + "123"
    hits = [str(p) for p in ROOT.rglob("*")
            if p.is_file() and ".git" not in p.parts and p != pathlib.Path(__file__).resolve()
            and p.suffix in {".py", ".md", ".txt", ".example", ".yaml", ".yml", ".json", ".toml", ""}
            and needle in p.read_text(errors="ignore")]
    assert hits == []
