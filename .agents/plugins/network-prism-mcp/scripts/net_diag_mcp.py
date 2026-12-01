"""Network Prism local diagnostic MCP server (Stdio JSON-RPC 2.0).

Uses only the Python 3.12 standard library. Strictly inspects L3/L4 socket/port
metadata and never captures, parses, or stores packet payloads.
"""

from __future__ import annotations

import csv
import ctypes
from ctypes import wintypes
import io
import ipaddress
import json
import re
import socket
import struct
import subprocess
import sys
from typing import Any

SUPPORTED_PROTOCOL_VERSIONS = {"2024-11-05", "2025-03-26", "2025-06-18"}
DEFAULT_PROTOCOL_VERSION = "2025-03-26"
SERVER_INFO = {"name": "network-prism-diag", "version": "0.1.0"}

TCP_FLAG_BITS = {
    "FIN": 0x01,
    "SYN": 0x02,
    "RST": 0x04,
    "PSH": 0x08,
    "ACK": 0x10,
    "URG": 0x20,
}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_ipv4_interfaces",
        "description": (
            "List active Windows local IPv4 addresses, elevation (isAdmin) status, "
            "and the recommended non-loopback IPv4 address for Raw Socket (SIO_RCVALL) binding."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    },
    {
        "name": "sample_port_pid_table",
        "description": (
            "Sample active Windows IPv4 TCP/UDP port-to-PID and process-name mappings "
            "(header/socket metadata only, zero payload inspection) to cross-check ProcessMapper."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "protocol": {
                    "type": "string",
                    "enum": ["all", "tcp", "udp"],
                    "default": "all",
                    "description": "Filter by transport protocol.",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 200,
                    "default": 40,
                    "description": "Maximum number of socket entries to return (1-200).",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "build_packet_fixture",
        "description": (
            "Generate a valid IPv4 + TCP/UDP/ICMP header-only binary/hex fixture for "
            "unit-testing the Rust capture parser without storing or generating payload bytes."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "protocol": {
                    "type": "string",
                    "enum": ["TCP", "UDP", "ICMP"],
                    "default": "TCP",
                },
                "srcIp": {
                    "type": "string",
                    "default": "192.168.0.10",
                    "description": "Source IPv4 address.",
                },
                "dstIp": {
                    "type": "string",
                    "default": "1.1.1.1",
                    "description": "Destination IPv4 address.",
                },
                "srcPort": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 65535,
                    "default": 52431,
                },
                "dstPort": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 65535,
                    "default": 443,
                },
                "tcpFlags": {
                    "type": "string",
                    "default": "SYN",
                    "description": "Comma-separated TCP flags from SYN,ACK,FIN,RST,PSH,URG.",
                },
                "simulatedPayloadBytes": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 1460,
                    "default": 0,
                    "description": "Virtual payload byte count reflected in IPv4/UDP length headers only.",
                },
            },
            "additionalProperties": False,
        },
    },
]


def _check_is_admin() -> bool:
    """Return whether the current process has Windows administrator privileges."""
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())  # type: ignore[attr-defined]
    except Exception:
        return False


def _run_text_command(args: list[str]) -> str:
    """Execute a local Windows diagnostic command and decode output safely."""
    completed = subprocess.run(
        args,
        capture_output=True,
        timeout=10,
        check=False,
    )
    raw = completed.stdout or b""
    for enc in ("cp949", "utf-8", "mbcs"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _rfc1071_checksum(data: bytes) -> int:
    """Compute 16-bit one's complement Internet checksum (RFC 1071)."""
    if len(data) % 2 == 1:
        data += b"\x00"
    total = 0
    for i in range(0, len(data), 2):
        total += (data[i] << 8) + data[i + 1]
    while total >> 16:
        total = (total & 0xFFFF) + (total >> 16)
    return (~total) & 0xFFFF


def handle_list_ipv4_interfaces(_arguments: dict[str, Any]) -> dict[str, Any]:
    """List local IPv4 addresses and determine a recommended Raw Socket bind IP."""
    is_admin = _check_is_admin()
    hostname = socket.gethostname()
    seen: list[str] = []

    def add_ip(ip_str: str) -> None:
        try:
            addr = ipaddress.IPv4Address(ip_str.strip())
        except ipaddress.AddressValueError:
            return
        canonical = str(addr)
        if canonical != "0.0.0.0" and canonical not in seen:
            seen.append(canonical)

    udp_probe_ip: str | None = None
    sock: socket.socket | None = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.settimeout(0.5)
        sock.connect(("1.1.1.1", 80))
        udp_probe_ip = sock.getsockname()[0]
        add_ip(udp_probe_ip)
    except OSError:
        udp_probe_ip = None
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    try:
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            add_ip(str(info[4][0]))
    except OSError:
        pass

    try:
        ipconfig_out = _run_text_command(["ipconfig"])
        for match in re.findall(r"IPv4[^:\r\n]*:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)", ipconfig_out):
            add_ip(match)
    except Exception:
        pass

    recommended: str | None = None
    if udp_probe_ip and not ipaddress.IPv4Address(udp_probe_ip).is_loopback:
        recommended = udp_probe_ip
    else:
        for ip_str in seen:
            addr = ipaddress.IPv4Address(ip_str)
            if not addr.is_loopback and not addr.is_link_local:
                recommended = ip_str
                break
        if recommended is None:
            for ip_str in seen:
                if not ipaddress.IPv4Address(ip_str).is_loopback:
                    recommended = ip_str
                    break
        if recommended is None and seen:
            recommended = seen[0]

    return {
        "isAdmin": is_admin,
        "hostname": hostname,
        "recommendedBindIp": recommended,
        "ipv4Addresses": seen,
    }


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_void_p),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", ctypes.c_wchar * 260),
    ]


def _load_pid_process_map() -> dict[int, str]:
    """Build a PID -> process image name map using Win32 CreateToolhelp32Snapshot."""
    pid_map: dict[int, str] = {0: "System Idle Process", 4: "System"}
    try:
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
        kernel32.Process32FirstW.restype = wintypes.BOOL
        kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
        kernel32.Process32NextW.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        snap = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)
        invalid_handle = wintypes.HANDLE(-1).value
        if snap and snap != invalid_handle:
            try:
                entry = _PROCESSENTRY32W()
                entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
                if kernel32.Process32FirstW(snap, ctypes.byref(entry)):
                    while True:
                        if entry.th32ProcessID not in pid_map and entry.szExeFile:
                            pid_map[int(entry.th32ProcessID)] = str(entry.szExeFile)
                        if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                            break
            finally:
                kernel32.CloseHandle(snap)
            return pid_map
    except Exception:
        pass

    try:
        out = _run_text_command(["tasklist", "/FO", "CSV", "/NH"])
        reader = csv.reader(io.StringIO(out))
        for row in reader:
            if len(row) < 2:
                continue
            name = row[0].strip()
            try:
                pid = int(row[1].strip())
            except ValueError:
                continue
            if name:
                pid_map[pid] = name
    except Exception:
        pass
    return pid_map


def _split_ipv4_endpoint(endpoint: str) -> tuple[str, int] | None:
    """Parse an IPv4 endpoint like '192.168.0.10:443' or '*:*'."""
    if endpoint.startswith("[") or endpoint.count(":") != 1:
        return None
    host, port_str = endpoint.split(":", 1)
    if host == "*" or port_str == "*":
        return (host, 0)
    try:
        ipaddress.IPv4Address(host)
        port = int(port_str)
    except (ipaddress.AddressValueError, ValueError):
        return None
    return (host, port)


def handle_sample_port_pid_table(arguments: dict[str, Any]) -> dict[str, Any]:
    """Sample active Windows IPv4 TCP/UDP port-to-PID mappings."""
    protocol_filter = str(arguments.get("protocol", "all")).lower()
    if protocol_filter not in {"all", "tcp", "udp"}:
        raise ValueError("protocol must be one of 'all', 'tcp', or 'udp'")

    raw_limit = arguments.get("limit", 40)
    if not isinstance(raw_limit, int) or isinstance(raw_limit, bool):
        raise ValueError("limit must be an integer between 1 and 200")
    limit = max(1, min(200, raw_limit))

    pid_map = _load_pid_process_map()
    netstat_out = _run_text_command(["netstat", "-ano"])

    matched: list[dict[str, Any]] = []
    for line in netstat_out.splitlines():
        parts = line.split()
        if not parts:
            continue
        proto = parts[0].upper()
        if proto not in {"TCP", "UDP"}:
            continue
        if protocol_filter != "all" and proto.lower() != protocol_filter:
            continue

        if proto == "TCP" and len(parts) >= 5:
            local_raw, remote_raw, state, pid_raw = parts[1], parts[2], parts[3], parts[4]
        elif proto == "UDP" and len(parts) >= 4:
            local_raw, remote_raw, state, pid_raw = parts[1], parts[2], "STATELESS", parts[3]
        else:
            continue

        local_ep = _split_ipv4_endpoint(local_raw)
        remote_ep = _split_ipv4_endpoint(remote_raw)
        if local_ep is None or remote_ep is None:
            continue

        try:
            pid = int(pid_raw)
        except ValueError:
            continue

        matched.append(
            {
                "protocol": proto,
                "localIp": local_ep[0],
                "localPort": local_ep[1],
                "remoteIp": remote_ep[0],
                "remotePort": remote_ep[1],
                "state": state,
                "pid": pid,
                "processName": pid_map.get(pid, "unknown"),
            }
        )

    returned = matched[:limit]
    unique_processes = sorted({entry["processName"] for entry in returned})

    return {
        "totalMatched": len(matched),
        "returnedCount": len(returned),
        "uniqueProcesses": unique_processes,
        "entries": returned,
    }


def _validate_port(value: Any, name: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not (0 <= value <= 65535):
        raise ValueError(f"{name} must be an integer between 0 and 65535")
    return value


def handle_build_packet_fixture(arguments: dict[str, Any]) -> dict[str, Any]:
    """Build a valid IPv4 + L4 header-only binary/hex fixture for unit tests."""
    proto = str(arguments.get("protocol", "TCP")).upper()
    if proto not in {"TCP", "UDP", "ICMP"}:
        raise ValueError("protocol must be one of 'TCP', 'UDP', or 'ICMP'")

    src_ip = ipaddress.IPv4Address(str(arguments.get("srcIp", "192.168.0.10")))
    dst_ip = ipaddress.IPv4Address(str(arguments.get("dstIp", "1.1.1.1")))
    src_port = _validate_port(arguments.get("srcPort", 52431), "srcPort")
    dst_port = _validate_port(arguments.get("dstPort", 443), "dstPort")

    sim_payload = arguments.get("simulatedPayloadBytes", 0)
    if not isinstance(sim_payload, int) or isinstance(sim_payload, bool) or not (0 <= sim_payload <= 1460):
        raise ValueError("simulatedPayloadBytes must be an integer between 0 and 1460")

    if proto == "TCP":
        proto_num = 6
        l4_header_len = 20
        flags_raw = str(arguments.get("tcpFlags", "SYN"))
        flag_byte = 0
        for token in flags_raw.split(","):
            key = token.strip().upper()
            if not key:
                continue
            if key not in TCP_FLAG_BITS:
                raise ValueError(f"Unsupported TCP flag '{key}'. Allowed: SYN,ACK,FIN,RST,PSH,URG")
            flag_byte |= TCP_FLAG_BITS[key]

        l4_wo_csum = struct.pack(
            "!HHIIBBHHH",
            src_port,
            dst_port,
            1,
            0,
            0x50,
            flag_byte,
            65535,
            0,
            0,
        )
        pseudo_hdr = struct.pack(
            "!4s4sBBH",
            src_ip.packed,
            dst_ip.packed,
            0,
            proto_num,
            l4_header_len + sim_payload,
        )
        tcp_csum = _rfc1071_checksum(pseudo_hdr + l4_wo_csum)
        l4_header = struct.pack(
            "!HHIIBBHHH",
            src_port,
            dst_port,
            1,
            0,
            0x50,
            flag_byte,
            65535,
            tcp_csum,
            0,
        )
        out_src_port, out_dst_port = src_port, dst_port
    elif proto == "UDP":
        proto_num = 17
        l4_header_len = 8
        udp_len = l4_header_len + sim_payload
        l4_header = struct.pack("!HHHH", src_port, dst_port, udp_len, 0)
        out_src_port, out_dst_port = src_port, dst_port
    else:
        proto_num = 1
        l4_header_len = 8
        icmp_wo_csum = struct.pack("!BBHHH", 8, 0, 0, 1, 1)
        icmp_csum = _rfc1071_checksum(icmp_wo_csum)
        l4_header = struct.pack("!BBHHH", 8, 0, icmp_csum, 1, 1)
        out_src_port, out_dst_port = 0, 0

    total_ip_len = 20 + l4_header_len + sim_payload
    ip_wo_csum = struct.pack(
        "!BBHHHBBH4s4s",
        0x45,
        0,
        total_ip_len,
        0x1234,
        0x4000,
        64,
        proto_num,
        0,
        src_ip.packed,
        dst_ip.packed,
    )
    ip_csum = _rfc1071_checksum(ip_wo_csum)
    ip_header = struct.pack(
        "!BBHHHBBH4s4s",
        0x45,
        0,
        total_ip_len,
        0x1234,
        0x4000,
        64,
        proto_num,
        ip_csum,
        src_ip.packed,
        dst_ip.packed,
    )

    raw_bytes = ip_header + l4_header
    return {
        "headerHex": raw_bytes.hex(),
        "headerBytes": list(raw_bytes),
        "headerByteLength": len(raw_bytes),
        "reportedTotalPacketLength": len(raw_bytes) + sim_payload,
        "expectedMeta": {
            "protocol": proto,
            "srcIp": str(src_ip),
            "dstIp": str(dst_ip),
            "srcPort": out_src_port,
            "dstPort": out_dst_port,
        },
    }


TOOL_DISPATCH = {
    "list_ipv4_interfaces": handle_list_ipv4_interfaces,
    "sample_port_pid_table": handle_sample_port_pid_table,
    "build_packet_fixture": handle_build_packet_fixture,
}


def _send_response(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _handle_request(msg: dict[str, Any]) -> dict[str, Any] | None:
    req_id = msg.get("id")
    is_notification = "id" not in msg or req_id is None
    method = msg.get("method")

    if is_notification:
        return None

    if not isinstance(method, str):
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32600, "message": "Invalid Request: missing method"},
        }

    params = msg.get("params") or {}
    if not isinstance(params, dict):
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32602, "message": "Invalid params"},
        }

    if method == "initialize":
        client_ver = params.get("protocolVersion")
        negotiated = (
            client_ver
            if isinstance(client_ver, str) and client_ver in SUPPORTED_PROTOCOL_VERSIONS
            else DEFAULT_PROTOCOL_VERSION
        )
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": negotiated,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}

    if method == "tools/call":
        tool_name = params.get("name")
        if not isinstance(tool_name, str) or tool_name not in TOOL_DISPATCH:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": f"Unknown tool: {tool_name}"}],
                    "isError": True,
                },
            }
        arguments = params.get("arguments") or {}
        if not isinstance(arguments, dict):
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": "Tool arguments must be an object"}],
                    "isError": True,
                },
            }
        try:
            result = TOOL_DISPATCH[tool_name](arguments)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(result, ensure_ascii=False, indent=2),
                        }
                    ],
                    "isError": False,
                },
            }
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": str(exc)}],
                    "isError": True,
                },
            }

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def main() -> int:
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")

    while True:
        line = sys.stdin.readline()
        if not line:
            break
        stripped = line.strip()
        if not stripped:
            continue

        try:
            msg = json.loads(stripped)
        except json.JSONDecodeError as exc:
            _send_response(
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": f"Parse error: {exc}"},
                }
            )
            continue

        if not isinstance(msg, dict):
            _send_response(
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32600, "message": "Invalid Request"},
                }
            )
            continue

        resp = _handle_request(msg)
        if resp is not None:
            _send_response(resp)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
