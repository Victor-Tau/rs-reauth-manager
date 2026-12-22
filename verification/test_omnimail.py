"""Check the actual OmniMail HTTPS adapter without external traffic."""
import json
import socket
import ssl
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "protocol"))
import omnimail


class OmniMailTests(unittest.TestCase):
    def setUp(self):
        self.params = {"host": "mail.example", "timeoutSeconds": 5}
        self.token = "om_at_fixture"

    def request(self, data, status=200, auth=False, content_type="application/json"):
        params = dict(self.params)
        if auth:
            params["accessToken"] = self.token
        with patch.object(omnimail, "PublicHTTPS") as ctor:
            conn = ctor.return_value
            response = conn.getresponse.return_value.__enter__.return_value
            response.status = status
            response.headers.get_content_type.return_value = content_type
            response.read.return_value = json.dumps(data).encode()
            result = omnimail.run(params)
            headers = {"Accept": "application/json"}
            if auth:
                headers["Authorization"] = "Bearer " + self.token
            conn.request.assert_called_once_with("GET", "/api/domains" if auth else "/api/config", headers=headers)
            conn.close.assert_called_once()
            if status != 200:
                response.read.assert_not_called()
            self.assertNotIn(self.token, str(result))
            return result

    def test_config_and_domains_expose_only_validated_fields(self):
        self.assertEqual(self.request({"mailRefreshInterval": 0, "other": self.token}), {"mailRefreshInterval": 0})
        rows = [{"name": "Mail.Example", "isActive": True, "private": self.token},
                {"name": "off.example", "isActive": False}]
        self.assertEqual(self.request({"domains": rows}, auth=True), {"domains": ["mail.example"]})
        self.assertEqual(self.request({"domains": []}, auth=True), {"domains": []})

    def test_rejects_malformed_large_or_redirected_replies(self):
        for status in (302, 401, 403, 429, 503):
            self.assertEqual(self.request(self.token, status, True), {"error": "http", "status": status})
        for body in ({}, {"mailRefreshInterval": True}, {"mailRefreshInterval": -1}):
            self.assertEqual(self.request(body), {"error": "format"})
        self.assertEqual(self.request({}, content_type="text/html"), {"error": "format"})
        self.assertEqual(self.request({"domains": [{"name": "a@b.com", "isActive": True}]}, auth=True), {"error": "format"})
        self.assertEqual(self.request("x" * omnimail.MAX_BYTES), {"error": "limit"})

    def test_bad_host_and_token_never_connect(self):
        with patch.object(omnimail, "PublicHTTPS") as ctor:
            for invalid in ({"host": "localhost"}, {"host": "127.0.0.1"}, {"host": "user@mail.example"},
                            {"accessToken": "om_rt_fixture"}, {"accessToken": "om_at_fixture\r\n"}):
                self.assertEqual(omnimail.run(self.params | invalid), {"error": "invalid"})
            ctor.assert_not_called()

    def test_resolver_blocks_private_and_reserved_addresses(self):
        for address in ("127.0.0.1", "10.0.1.2", "169.254.169.254", "100.64.0.1", "224.0.0.1",
                        "192.0.0.1", "::1", "fd00::2", "fe80::3", "::ffff:127.0.0.1", "2002:7f00:1::"):
            family = socket.AF_INET6 if ":" in address else socket.AF_INET
            with patch.object(socket, "getaddrinfo", return_value=[(family, 0, 0, "", (address, 443))]):
                with self.assertRaises(PermissionError):
                    omnimail.public_address("mail.example")

    def test_tls_keeps_hostname_and_connects_only_to_checked_ip(self):
        context = MagicMock(spec=ssl.SSLContext)
        context.verify_mode = ssl.CERT_REQUIRED
        context.check_hostname = True
        conn = omnimail.PublicHTTPS("mail.example", timeout=5, context=context)
        with patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, 0, 0, "", ("1.1.1.1", 443))]), \
                patch.object(socket, "create_connection") as connect:
            conn.connect()
            connect.assert_called_once_with(("1.1.1.1", 443), 5)
            context.wrap_socket.assert_called_once_with(connect.return_value.__enter__.return_value, server_hostname="mail.example")
