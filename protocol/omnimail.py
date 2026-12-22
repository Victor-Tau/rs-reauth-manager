"""One-shot OmniMail configuration and domain checks. No mailbox access."""
import http.client
import ipaddress
import json
import re
import socket
import ssl
import sys

MAX_BYTES = 256 * 1024
MAX_DOMAINS = 256


def valid_name(value):
    return (isinstance(value, str) and 1 < len(value) <= 253 and "." in value
            and re.fullmatch(r"[a-zA-Z][a-zA-Z0-9-]*", value.rsplit(".", 1)[1])
            and all(re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", label)
                    for label in value.split(".")))


def public_address(host):
    for family, _, _, _, address in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM):
        ip = ipaddress.ip_address(address[0])
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            continue
        if family == socket.AF_INET6:
            if (ip not in ipaddress.ip_network("2000::/3") or ip.sixtofour or ip.teredo
                    or ip in ipaddress.ip_network("2001::/23")):
                continue
        elif family != socket.AF_INET or ip in ipaddress.ip_network("192.0.0.0/24"):
            continue
        return str(ip)
    raise PermissionError()


class PublicHTTPS(http.client.HTTPSConnection):
    def connect(self):
        # Connect only to the screened numeric address. Verify TLS against the original name.
        with socket.create_connection((public_address(self.host), 443), self.timeout) as raw:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


def project(data, authenticated):
    if not isinstance(data, dict):
        raise ValueError()
    if not authenticated:
        interval = data.get("mailRefreshInterval")
        if type(interval) is not int or interval not in (0, 5, 10, 30, 60, 120):
            raise ValueError()
        return {"mailRefreshInterval": interval}
    rows = data.get("domains")
    if not isinstance(rows, list):
        raise ValueError()
    domains = set()
    for row in rows:
        if not isinstance(row, dict) or not valid_name(row.get("name")) or type(row.get("isActive")) is not bool:
            raise ValueError()
        if row["isActive"]:
            domains.add(row["name"].lower())
    if len(domains) > MAX_DOMAINS:
        return {"error": "limit"}
    return {"domains": sorted(domains)}


class RequestError(Exception):
    def __init__(self, kind, **details):
        self.result = {"error": kind, **details}


def request(params, path, *, token=None, payload=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    conn = PublicHTTPS(params["host"], timeout=params["timeoutSeconds"], context=ssl.create_default_context())
    try:
        if payload is None:
            conn.request("GET", path, headers=headers)
        else:
            headers["Content-Type"] = "application/json"
            conn.request("POST", path, body=json.dumps(payload).encode(), headers=headers)
        with conn.getresponse() as response:
            if response.status != 200 and not (path == "/api/auth/token" and response.status == 201):
                if path == "/api/auth/token" and response.status in (400, 401, 403, 422):
                    raise RequestError("login")
                raise RequestError("http", status=response.status)
            if response.headers.get_content_type() != "application/json":
                raise ValueError()
            raw = response.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES:
                raise RequestError("limit")
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError()
            return data
    finally:
        conn.close()


def password_domains(params):
    login = params["login"]
    issued = request(params, "/api/auth/token", payload=login)
    access = issued.get("accessToken")
    refresh = issued.get("refreshToken")
    valid_access = isinstance(access, str) and re.fullmatch(r"om_at_[A-Za-z0-9_-]{1,1024}", access)
    valid_refresh = isinstance(refresh, str) and re.fullmatch(r"om_rt_[A-Za-z0-9_-]{1,1024}", refresh)
    try:
        if not valid_access or issued.get("tokenType", "Bearer") != "Bearer":
            raise RequestError("format")
        return project(request(params, "/api/domains", token=access), True)
    finally:
        # Only revoke a session this check created, including on failed domain reads.
        try:
            if valid_refresh:
                result = request(params, "/api/auth/token/revoke", payload={"refreshToken": refresh})
            elif valid_access:
                result = request(params, "/api/logout", token=access, payload={})
            else:
                raise RequestError("session")
            if result.get("ok") is not True:
                raise RequestError("session")
        except (RequestError, OSError, http.client.HTTPException, ValueError, RecursionError):
            raise RequestError("session") from None


def check(params):
    if not valid_name(params["host"]):
        return {"error": "invalid"}
    if "login" in params:
        if "accessToken" in params:
            return {"error": "invalid"}
        return password_domains(params)
    if "accessToken" in params:
        token = params["accessToken"]
        if not isinstance(token, str) or not re.fullmatch(r"om_at_[A-Za-z0-9_-]{1,1024}", token):
            return {"error": "invalid"}
        return project(request(params, "/api/domains", token=token), True)
    return project(request(params, "/api/config"), False)


def run(params):
    try:
        return check(params)
    except RequestError as error:
        return error.result
    except PermissionError:
        return {"error": "address"}
    except ssl.SSLError:
        return {"error": "tls"}
    except TimeoutError:
        return {"error": "timeout"}
    except (OSError, http.client.HTTPException):
        return {"error": "network"}
    except (KeyError, TypeError, ValueError, RecursionError):
        return {"error": "format"}


if __name__ == "__main__":
    print(json.dumps(run(json.load(sys.stdin))))
