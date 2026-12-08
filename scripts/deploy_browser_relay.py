#!/usr/bin/env python3
"""Update the shared browser relay to the active release, only when its code changed.

Runs after a release switches (scripts/receive_release.sh). Restarting the relay briefly disconnects
members' browsers and agent sessions, so an unchanged relay is left running. Restores the previous image
if the new one does not become healthy. Never prints environment values or secrets.
"""
import argparse
import fcntl
import json
import os
import subprocess
import time
import blue_green as bg

SERVICE = "browser-relay"
PATHS = ["browser-relay", "browser-extension", "Dockerfile"]


def compose(args, env, capture=False):
    return bg.run(["docker", "compose", "--profile", "browser", "-f", "compose.yaml", "-f", "compose.bluegreen.yaml",
                   "-f", "compose.audit.yaml", *args], env=env, capture_output=capture)


def container(env):
    return compose(["ps", "-a", "-q", SERVICE], env, True).stdout.strip()


def running_image(env):
    cid = container(env)
    if not cid:
        return None
    return bg.run(["docker", "inspect", "--format", "{{.Config.Image}}", cid], capture_output=True).stdout.strip() or None


def health(env):
    cid = container(env)
    if not cid:
        return "absent"
    return bg.run(["docker", "inspect", "--format", "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", cid],
                  capture_output=True).stdout.strip()


def wait_healthy(env, timeout, sleep=time.sleep, clock=time.monotonic):
    deadline = clock() + timeout
    while clock() < deadline:
        state = health(env)
        if state == "healthy":
            return True
        if state in ("unhealthy", "absent"):
            return False
        sleep(3)
    return False


def changed(old_sha, new_sha):
    """True unless both releases are known and the relay's files are identical between them."""
    if not old_sha:
        return True
    result = subprocess.run(["git", "diff", "--quiet", old_sha, new_sha, "--", *PATHS], capture_output=True)
    return result.returncode != 0


def start(image, env):
    env = dict(env, BROWSER_RELAY_IMAGE=image)
    compose(["up", "-d", "--no-deps", SERVICE], env)
    return env


def deploy(image, sha, timeout=120, sleep=time.sleep, clock=time.monotonic):
    bg.STATE.mkdir(exist_ok=True)
    with (bg.STATE / "deploy.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = bg.STATE / "release.json"
        manifest = json.loads(path.read_text())
        if manifest.get("phase") != "stable":
            raise RuntimeError("Release in progress or unfinished; update the browser relay after it is stable")
        active = manifest["slots"][manifest["active"]]
        if sha != active.get("sha") or image != active.get("image"):
            raise RuntimeError("Deploy the browser relay from the active release's image and SHA only")
        env = os.environ.copy()
        previous = running_image(env)
        recorded = manifest.get("browser_relay", {})
        if previous and health(env) == "healthy" and not changed(recorded.get("sha"), sha):
            print("Browser relay unchanged in this release. No runtime changes made.")
            return "unchanged"
        bg.prepare_image(image, sha)
        start(image, env)
        if wait_healthy(env, timeout, sleep, clock):
            manifest["browser_relay"] = {"image": image, "sha": sha}
            bg.write_json(path, manifest)
            print("Browser relay deployed and healthy.")
            return "deployed"
        if previous and previous != image:
            start(previous, env)
            restored = wait_healthy(env, timeout, sleep, clock)
            raise RuntimeError("New browser relay was not healthy; previous image " + ("restored" if restored else "restore FAILED, inspect now"))
        raise RuntimeError("Browser relay was not healthy and no previous image exists; browser tools are unavailable")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--image", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args()
    deploy(args.image, args.sha, args.timeout)


if __name__ == "__main__":
    main()
