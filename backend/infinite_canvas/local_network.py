"""Physical IPv4 addresses for the desktop host and the standalone launcher."""

from __future__ import annotations

import ipaddress
import os
import platform
import re
import socket
import struct
import subprocess

_VIRTUAL = re.compile(
    r"^(?:lo\d*$|utun|ipsec|tun\d|tap\d|docker|veth|vmnet|vboxnet|virbr|br-|bridge\d|awdl|llw|wg\d|zt)"
    r"|virtual|vpn|wireguard|tailscale|zerotier|hyper-v|loopback",
    re.IGNORECASE,
)
_BENCHMARK = ipaddress.IPv4Network("198.18.0.0/15")


def usable_lan_addresses(addresses) -> list[str]:
    result = {}
    for value in addresses:
        try:
            address = ipaddress.IPv4Address(value)
        except (ValueError, TypeError):
            continue
        if 0 < address.packed[0] < 224 and not (
            address.is_loopback or address.is_link_local or address in _BENCHMARK
        ):
            result[str(address)] = None
    return list(result)


def _mac_addresses() -> list[str]:
    try:
        details = subprocess.check_output(
            ["/sbin/ifconfig", "-au"], text=True, timeout=1, stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    addresses = []
    adapter = ""
    for line in details.splitlines():
        if line and not line[0].isspace():
            adapter = line.partition(":")[0]
        elif re.fullmatch(r"(?:en|bond|vlan)[0-9]+", adapter) and line.lstrip().startswith("inet "):
            addresses.append(line.split()[1])
    return addresses


def _linux_addresses() -> list[str]:
    import fcntl

    addresses = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            for _, name in socket.if_nameindex():
                if _VIRTUAL.search(name):
                    continue
                interface = struct.pack("256s", name.encode()[:15])
                try:
                    flags = fcntl.ioctl(probe.fileno(), 0x8913, interface)
                    if not struct.unpack_from("H", flags, 16)[0] & 1:  # IFF_UP
                        continue
                    info = fcntl.ioctl(probe.fileno(), 0x8915, interface)
                except OSError:
                    continue
                addresses.append(socket.inet_ntoa(info[20:24]))
    except OSError:
        pass
    return addresses


def _windows_addresses() -> list[str]:
    powershell = os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"),
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    )
    command = (
        "Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' } | ForEach-Object { "
        "$label = $_.Name + ' ' + $_.InterfaceDescription; "
        "Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | "
        "ForEach-Object { $_.IPAddress + [char]9 + $label } }"
    )
    try:
        details = subprocess.check_output(
            [powershell, "-NoProfile", "-NonInteractive", "-Command", command],
            text=True, errors="replace", timeout=3, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return []
    return [
        ip for line in details.splitlines() for ip, _, adapter in [line.partition("\t")]
        if adapter and not _VIRTUAL.search(adapter)
    ]


def interface_ipv4_addresses() -> list[str]:
    platform_scan = {
        "Darwin": _mac_addresses, "Linux": _linux_addresses, "Windows": _windows_addresses,
    }.get(platform.system())
    return platform_scan() if platform_scan else []


def physical_lan_ipv4_addresses() -> list[str]:
    return usable_lan_addresses(interface_ipv4_addresses())


def local_client(request) -> bool:
    host = str(request.client.host if request.client else "").strip().lower()
    if host in {"localhost", "testclient"}:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False
