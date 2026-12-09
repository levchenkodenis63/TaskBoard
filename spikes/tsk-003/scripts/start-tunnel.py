#!/usr/bin/env python3
"""Запуск временного стенда TSK-003 и HTTPS-туннеля."""
import argparse
import getpass
import http.server
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[3]
SERVER = PROJECT / "spikes/tsk-003/src/server.ts"
BOT_ID = "9109190464"
TUNNEL_PATTERN = re.compile(r"https://[a-z0-9-]+\.app\.lhr\.life")


def request_json(url, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def wait_health(url, process):
    for _ in range(30):
        if process.poll() is not None:
            raise RuntimeError("Процесс завершился до проверки соединения.")
        try:
            if request_json(url + "/health") == {"ok": True}:
                return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError("Стенд не ответил на проверку соединения.")


class HealthHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/health":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def log_message(self, format, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="проверить туннель без Telegram")
    args = parser.parse_args()
    if not args.check and not sys.stdin.isatty():
        raise RuntimeError("Запустите скрипт в Терминале для скрытого ввода ключей.")

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    health_server = http.server.HTTPServer(("127.0.0.1", port), HealthHandler)
    thread = threading.Thread(target=health_server.serve_forever, daemon=True)
    thread.start()
    tunnel = None
    stand = None
    try:
        with tempfile.TemporaryDirectory(prefix="taskboard-tunnel-") as temp:
            log_path = Path(temp) / "tunnel.log"
            with log_path.open("w+") as log:
                tunnel = subprocess.Popen([
                    "ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes",
                    "-o", "IdentityAgent=none", "-o", "IdentityFile=none",
                    "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new",
                    "-o", "UserKnownHostsFile=" + str(Path(temp) / "known_hosts"),
                    "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=15",
                    "-o", "ServerAliveInterval=60", "-o", "ServerAliveCountMax=5",
                    "-R", "80:127.0.0.1:" + str(port), "nokey@localhost.run",
                ], stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
                origin = None
                for _ in range(30):
                    if tunnel.poll() is not None:
                        raise RuntimeError("Туннель не запустился. Проверьте соединение с localhost.run.")
                    log.flush()
                    match = TUNNEL_PATTERN.search(log_path.read_text(errors="replace"))
                    if match:
                        origin = match.group(0)
                        break
                    time.sleep(1)
                if not origin:
                    raise RuntimeError("Туннель не предоставил адрес за 30 секунд.")
                wait_health(origin, tunnel)
                print("\nТуннель отвечает. Адреса для BotFather:\n", flush=True)
                print("Redirect URI:  " + origin + "/auth/callback")
                print("Trusted Origin: " + origin)
                print("Кнопка Mini App: " + origin + "/miniapp", flush=True)
                if args.check:
                    print("\nПроверка туннеля завершена.")
                    return

                token = getpass.getpass("\nТокен тестового бота (скрытый ввод): ").strip()
                if not re.fullmatch(BOT_ID + r":[A-Za-z0-9_-]+", token):
                    raise RuntimeError("Токен не соответствует тестовому боту.")

                def bot_api(method, payload=None):
                    try:
                        result = request_json("https://api.telegram.org/bot" + token + "/" + method, payload or {})
                    except (OSError, ValueError):
                        raise RuntimeError("Telegram Bot API не ответил или отклонил запрос.") from None
                    if not result.get("ok"):
                        raise RuntimeError("Telegram Bot API отклонил запрос.")
                    return result["result"]

                if str(bot_api("getMe")["id"]) != BOT_ID:
                    raise RuntimeError("Проверка тестового бота не прошла.")
                current = bot_api("getWebhookInfo").get("url", "")
                if current and current != origin + "/telegram/webhook":
                    print("\nУ бота уже настроен webhook. Для этого теста его адрес будет заменён.")
                    if input("Переключить webhook на новый стенд? [д/Н] ").strip().lower() not in ("д", "да", "y", "yes"):
                        return
                client_secret = getpass.getpass("Client Secret из Login Widget (скрытый ввод): ").strip()
                if not client_secret:
                    raise RuntimeError("Client Secret не введён.")

                health_server.shutdown()
                health_server.server_close()
                hook_secret = secrets.token_urlsafe(32)
                env = dict(os.environ, PUBLIC_ORIGIN=origin, HOST="127.0.0.1", PORT=str(port),
                           TELEGRAM_OIDC_CLIENT_ID=BOT_ID, TELEGRAM_OIDC_CLIENT_SECRET=client_secret,
                           TELEGRAM_BOT_TOKEN=token, TELEGRAM_WEBHOOK_SECRET=hook_secret)
                stand = subprocess.Popen(["node", "--experimental-transform-types", str(SERVER)],
                                         cwd=PROJECT, env=env)
                wait_health("http://127.0.0.1:" + str(port), stand)
                wait_health(origin, tunnel)
                bot_api("setWebhook", {"url": origin + "/telegram/webhook",
                                      "secret_token": hook_secret, "allowed_updates": ["message"]})
                if bot_api("getWebhookInfo").get("url") != origin + "/telegram/webhook":
                    raise RuntimeError("Telegram не подтвердил адрес webhook.")
                print("\nБот подключён. Обновите адреса в BotFather и оставьте это окно открытым.", flush=True)
                while stand.poll() is None and tunnel.poll() is None:
                    addresses = TUNNEL_PATTERN.findall(log_path.read_text(errors="replace"))
                    if addresses and addresses[-1] != origin:
                        raise RuntimeError(
                            "Сервис сменил адрес туннеля. Запустите скрипт снова и обновите адреса в BotFather."
                        )
                    time.sleep(2)
                raise RuntimeError("Стенд или туннель остановился. Запустите скрипт снова.")
    finally:
        health_server.shutdown()
        health_server.server_close()
        for process in (stand, tunnel):
            if process and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nСтенд и туннель остановлены.")
    except (RuntimeError, OSError) as error:
        print("Ошибка: " + str(error), file=sys.stderr)
        sys.exit(1)
