#!/usr/bin/env python3
"""
Axonwall & EluvixOS Commit-Bound Tri-BOM Generator.
Emits deterministic, commit-hash-addressed artifacts for every Git commit:
  - sbom-<commit_sha>.cdx.json        (CycloneDX 1.6 Software BOM)
  - sbom-<commit_sha>.spdx.json       (SPDX 2.3 Software BOM)
  - aibom-<commit_sha>.cdx.json       (CycloneDX 1.6 AI/ML BOM)
  - cbom-<commit_sha>.cdx.json        (CycloneDX 1.6 Crypto BOM + NIST PQC)
  - bom-manifest-<commit_sha>.json    (Commit-bound manifest with SHA-256 digests)
  - bom-statement-<commit_sha>.intoto.jsonl (in-toto Statement v1)
  - SHA256SUMS-<commit_sha>.txt       (Checksums of all generated BOM files)

Uses only Python 3 stdlib so it runs reliably in every repository with zero setup.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
from typing import Dict, List, Optional, Sequence, Set, Tuple

MAX_SCAN_BYTES = 1_500_000
SKIP_DIRS = {
    ".git", "node_modules", ".next", "dist", "build", "vendor",
    ".cache", "_site", "output", ".repospec-cli", "__pycache__",
}
TEXT_EXTS = {
    ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".php",
    ".sh", ".bash", ".yml", ".yaml", ".json", ".toml", ".md", ".mdx",
    ".config", ".env", ".kt", ".kts", ".java", ".rs", ".c", ".h",
}

PRIVATE_KEY_HEADER_RE = re.compile(
    r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----"
)
BASE64_LINE_RE = re.compile(r"^[A-Za-z0-9+/=]{40,}$")

ACTION_USES_RE = re.compile(r"^\s*(?:-\s*)?uses:\s*['\"]?([A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+)@([A-Za-z0-9._-]+)['\"]?")
DOCKER_FROM_RE = re.compile(r"^\s*FROM\s+(?:--platform=\S+\s+)?([^\s#]+)", re.IGNORECASE)
YAML_IMAGE_RE = re.compile(r"^\s*image:\s*['\"]?([A-Za-z0-9./:_-]+:[A-Za-z0-9._-]+)['\"]?")
GO_REQ_RE = re.compile(r"^\s*([a-zA-Z0-9.-]+/[a-zA-Z0-9._/-]+)\s+(v[0-9A-Za-z.+-]+)")
PY_REQ_RE = re.compile(r"^\s*([A-Za-z0-9_.-]+)\s*(?:==|>=|~=)\s*([0-9A-Za-z._+-]+)")

AI_SDK_PACKAGES = {
    "@anthropic-ai/sdk": "Anthropic SDK",
    "openai": "OpenAI SDK",
    "@google/genai": "Google GenAI SDK",
    "@google/generative-ai": "Google Generative AI SDK",
    "ai": "Vercel AI SDK",
    "@ai-sdk/openai": "Vercel AI SDK OpenAI Provider",
    "@ai-sdk/anthropic": "Vercel AI SDK Anthropic Provider",
    "@ai-sdk/google": "Vercel AI SDK Google Provider",
    "@modelcontextprotocol/sdk": "Model Context Protocol SDK",
    "ollama": "Ollama Client SDK",
    "langchain": "LangChain",
    "@langchain/core": "LangChain Core",
    "litellm": "LiteLLM",
    "vllm": "vLLM Inference Engine",
    "faster-whisper": "Faster-Whisper STT",
}

AI_MODEL_PATTERNS = [
    ("claude", re.compile(r"\b(claude-(?:opus|sonnet|haiku|[0-9])[a-zA-Z0-9._-]{0,30})\b")),
    ("gpt", re.compile(r"\b(gpt-(?:4o|4|5|o1|o3|o4)[a-zA-Z0-9._-]{0,24})\b")),
    ("gemini", re.compile(r"\b(gemini-(?:1\.5|2\.[05]|3\.[0-9])[a-zA-Z0-9._-]{0,24})\b")),
    ("deepseek", re.compile(r"\b(deepseek-[a-zA-Z0-9._-]{2,32})\b", re.IGNORECASE)),
    ("whisper", re.compile(r"\b((?:faster-)?whisper-[a-zA-Z0-9._-]{2,24})\b", re.IGNORECASE)),
    ("kokoro", re.compile(r"\b(kokoro-[a-zA-Z0-9._-]{2,24})\b", re.IGNORECASE)),
    ("vllm-sr", re.compile(r"\b(vllm-sr)\b", re.IGNORECASE)),
]

CRYPTO_RULES = [
    ("SHA-256", "hash", "256", 2, "quantum-safe-level-2", re.compile(r"\b(?:SHA-?256|sha256|CONFIG_CRYPTO_SHA256|MODULE_SIG_SHA256)\b")),
    ("SHA-512", "hash", "512", 5, "quantum-safe-level-5", re.compile(r"\b(?:SHA-?512|sha512|CONFIG_CRYPTO_SHA512|MODULE_SIG_SHA512)\b")),
    ("SHA-1", "hash", "160", 0, "deprecated-classical", re.compile(r"\b(?:SHA-?1|sha1sum|crypto/sha1)\b")),
    ("MD5", "hash", "128", 0, "deprecated-classical", re.compile(r"\b(?:MD5sum|crypto/md5|hashlib\.md5)\b")),
    ("AES-256-GCM", "ae", "256", 3, "quantum-safe-symmetric", re.compile(r"\b(?:AES-?256-?GCM|aes-256-gcm|CONFIG_CRYPTO_GCM|CONFIG_CRYPTO_AES_NI_INTEL)\b")),
    ("ChaCha20-Poly1305", "ae", "256", 3, "quantum-safe-symmetric", re.compile(r"\b(?:ChaCha20-?Poly1305|chacha20poly1305|CONFIG_CRYPTO_CHACHA20_X86_64)\b")),
    ("Ed25519", "signature", "255", 0, "classical-pqc-migration-planned", re.compile(r"\b(?:Ed25519|ed25519|crypto/ed25519)\b")),
    ("X25519", "key-agree", "255", 0, "classical-pqc-migration-planned", re.compile(r"\b(?:X25519|x25519|CONFIG_WIREGUARD)\b")),
    ("ECDSA-P256", "signature", "256", 0, "classical-pqc-migration-planned", re.compile(r"\b(?:P-256|prime256v1|secp256r1|ECDSA)\b")),
    ("RSA-2048", "pke", "2048", 0, "classical-pqc-migration-planned", re.compile(r"\b(?:rsa:2048|rsa-2048|RSA-2048)\b", re.IGNORECASE)),
    ("RSA-4096", "pke", "4096", 0, "classical-pqc-migration-planned", re.compile(r"\b(?:rsa_keygen_bits:4096|rsa:4096|RSA-4096)\b", re.IGNORECASE)),
    ("TLS-1.3", "protocol", "1.3", 1, "hybrid-pqc-ready", re.compile(r"\b(?:TLS\s*1\.3|VersionTLS13|TLSv1\.3)\b")),
    ("scrypt", "kdf", "N/A", 2, "quantum-safe-symmetric", re.compile(r"\bscryptSync|golang\.org/x/crypto/scrypt\b")),
    ("HKDF", "kdf", "256", 2, "quantum-safe-symmetric", re.compile(r"\bHKDF|golang\.org/x/crypto/hkdf\b")),
    ("ML-KEM", "kem", "768/1024", 3, "nist-fips-203-pqc", re.compile(r"\b(?:ML-KEM|Kyber)\b", re.IGNORECASE)),
    ("ML-DSA", "signature", "65/87", 3, "nist-fips-204-pqc", re.compile(r"\b(?:ML-DSA|Dilithium)\b", re.IGNORECASE)),
    ("WireGuard-Noise-IK", "protocol", "256", 2, "classical-hybrid-ready", re.compile(r"\b(?:CONFIG_WIREGUARD|wireguard)\b")),
    ("OpenSSL-Signed-kexec", "protocol", "256", 0, "classical-pqc-migration-planned", re.compile(r"\b(?:CONFIG_KEXEC_SIG_FORCE|sbsign|sbverify)\b")),
]


def run_git(repo_dir: pathlib.Path, args: Sequence[str]) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), *args],
        capture_output=True, text=True, check=True,
    )
    return proc.stdout.strip()


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            h.update(chunk)
    return h.hexdigest()


def spdx_id(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9.-]+", "-", raw).strip("-")
    return f"SPDXRef-{cleaned or 'pkg'}"


def iter_tracked_files(repo_dir: pathlib.Path) -> List[pathlib.Path]:
    out = run_git(repo_dir, ["ls-files", "-z"])
    files: List[pathlib.Path] = []
    for rel in out.split("\x00"):
        if not rel:
            continue
        p = repo_dir / rel
        if any(part in SKIP_DIRS for part in pathlib.PurePosixPath(rel).parts):
            continue
        if p.is_file() and not p.is_symlink():
            files.append(p)
    return files


def safe_read_text(path: pathlib.Path) -> Optional[str]:
    try:
        if path.stat().st_size > MAX_SCAN_BYTES:
            return None
        return path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None


def detect_committed_private_keys(repo_dir: pathlib.Path, files: Sequence[pathlib.Path]) -> List[str]:
    """Fail-closed check for actual PEM private key bodies (skips regex/doc literals)."""
    hits: List[str] = []
    for path in files:
        if path.suffix.lower() not in {".pem", ".key", ".crt", ".pub", ".env", ".txt", ".conf", ".yaml", ".yml", ".json"}:
            continue
        text = safe_read_text(path)
        if not text:
            continue
        lines = text.splitlines()
        for idx, line in enumerate(lines):
            stripped = line.strip()
            if PRIVATE_KEY_HEADER_RE.fullmatch(stripped):
                # Require at least one following base64 key body line so doc/regex snippets don't false-positive.
                next_lines = [l.strip() for l in lines[idx + 1 : idx + 5] if l.strip()]
                if any(BASE64_LINE_RE.match(nl) for nl in next_lines):
                    hits.append(f"{path.relative_to(repo_dir).as_posix()}:{idx + 1}")
    return hits


def collect_sbom_components(repo_dir: pathlib.Path, files: Sequence[pathlib.Path]) -> Tuple[List[dict], Dict[str, int]]:
    components: List[dict] = []
    seen: Set[str] = set()
    counts: Dict[str, int] = {}

    def add(ecosystem: str, name: str, version: str, purl: str, rel_file: str, comp_type: str = "library", pinned: Optional[bool] = None, digest: str = "") -> None:
        key = f"{ecosystem}:{name}@{version}"
        if key in seen or not name:
            return
        seen.add(key)
        counts[ecosystem] = counts.get(ecosystem, 0) + 1
        props = [
            {"name": "axonwall:ecosystem", "value": ecosystem},
            {"name": "axonwall:source", "value": rel_file},
        ]
        if pinned is not None:
            props.append({"name": "axonwall:pinned", "value": str(pinned).lower()})
        comp: dict = {
            "type": comp_type,
            "bom-ref": f"pkg-{ecosystem}-{len(components) + 1}",
            "name": name,
            "version": version or "unspecified",
            "purl": purl,
            "properties": props,
        }
        if digest:
            comp["hashes"] = [{"alg": "SHA-256", "content": digest}]
        components.append(comp)

    for path in files:
        rel = path.relative_to(repo_dir).as_posix()
        fname = path.name

        if fname == "go.mod":
            txt = safe_read_text(path) or ""
            for line in txt.splitlines():
                m = GO_REQ_RE.match(line)
                if m and not line.strip().startswith("//"):
                    mod, ver = m.group(1), m.group(2)
                    add("golang", mod, ver, f"pkg:golang/{mod}@{ver}", rel)

        elif fname == "package.json":
            txt = safe_read_text(path)
            if txt:
                try:
                    data = json.loads(txt)
                    for sec in ("dependencies", "devDependencies", "optionalDependencies"):
                        deps = data.get(sec)
                        if isinstance(deps, dict):
                            for k, v in deps.items():
                                if isinstance(v, str):
                                    ver = v.lstrip("^~>=< ")
                                    add("npm", k, ver, f"pkg:npm/{k}@{ver}", rel)
                except json.JSONDecodeError:
                    pass

        elif fname == "composer.json":
            txt = safe_read_text(path)
            if txt:
                try:
                    data = json.loads(txt)
                    for sec in ("require", "require-dev"):
                        deps = data.get(sec)
                        if isinstance(deps, dict):
                            for k, v in deps.items():
                                if "/" in k and isinstance(v, str):
                                    add("composer", k, v, f"pkg:composer/{k}@{v}", rel)
                except json.JSONDecodeError:
                    pass

        elif fname.startswith("requirements") and fname.endswith(".txt"):
            txt = safe_read_text(path) or ""
            for line in txt.splitlines():
                if line.strip().startswith("#"):
                    continue
                m = PY_REQ_RE.match(line)
                if m:
                    add("pypi", m.group(1), m.group(2), f"pkg:pypi/{m.group(1)}@{m.group(2)}", rel)

        elif fname == "kernel-version.env":
            txt = safe_read_text(path) or ""
            kv = dict(line.split("=", 1) for line in txt.splitlines() if "=" in line and not line.strip().startswith("#"))
            if "KERNEL_VERSION" in kv:
                kver = kv["KERNEL_VERSION"].strip()
                ksha = kv.get("KERNEL_SHA256", "").strip()
                add("linux-kernel", "linux", kver, f"pkg:generic/linux@{kver}", rel, comp_type="operating-system", pinned=bool(ksha), digest=ksha)

        elif rel.startswith(".github/workflows/") and path.suffix in (".yml", ".yaml"):
            txt = safe_read_text(path) or ""
            for line in txt.splitlines():
                m = ACTION_USES_RE.match(line)
                if m:
                    act, ref = m.group(1), m.group(2)
                    is_pinned = bool(re.fullmatch(r"[0-9a-f]{40,64}", ref))
                    add("github-actions", act, ref, f"pkg:github/{act}@{ref}", rel, comp_type="application", pinned=is_pinned)

        elif fname.startswith("Dockerfile"):
            txt = safe_read_text(path) or ""
            for line in txt.splitlines():
                m = DOCKER_FROM_RE.match(line)
                if m and m.group(1).lower() != "scratch":
                    img = m.group(1)
                    name, _, tag = img.partition(":")
                    add("oci", name, tag or "latest", f"pkg:oci/{name}@{tag or 'latest'}", rel, comp_type="container")

        elif fname == "values.yaml" or fname == "Chart.yaml":
            txt = safe_read_text(path) or ""
            for line in txt.splitlines():
                m = YAML_IMAGE_RE.match(line)
                if m:
                    img = m.group(1)
                    name, _, tag = img.rsplit(":", 1)
                    add("oci", name, tag, f"pkg:oci/{name}@{tag}", rel, comp_type="container")

    components.sort(key=lambda c: (c["properties"][0]["value"], c["name"], c["version"]))
    return components, counts


def collect_aibom_components(repo_dir: pathlib.Path, files: Sequence[pathlib.Path]) -> List[dict]:
    items: List[dict] = []
    seen: Set[str] = set()

    def add(ctype: str, name: str, version: str, category: str, rel: str, line: int = 0) -> None:
        key = f"{ctype}:{name}"
        if key in seen:
            return
        seen.add(key)
        props = [{"name": "ai:category", "value": category}]
        if line > 0:
            props.append({"name": "axonwall:line", "value": str(line)})
        items.append({
            "type": ctype,
            "bom-ref": f"ai-{len(items) + 1}",
            "name": name,
            "version": version or "detected",
            "properties": props,
            "evidence": {"occurrences": [{"location": f"{rel}:{line}" if line else rel}]},
        })

    for path in files:
        rel = path.relative_to(repo_dir).as_posix()
        fname = path.name
        if fname == "SKILL.md" or rel.startswith(".claude/skills/"):
            add("application", f"agent-skill:{rel}", "repo", "agent-skill", rel)
            continue
        if fname.startswith("factory.config") and fname.endswith(".json"):
            add("application", f"agent-factory-config:{fname}", "repo", "agent-orchestrator", rel)
        if fname == "principles.md":
            add("data", "agent-policy:principles.md", "repo", "agent-guardrail", rel)
        if fname == "package.json":
            txt = safe_read_text(path)
            if txt:
                try:
                    data = json.loads(txt)
                    for sec in ("dependencies", "devDependencies"):
                        deps = data.get(sec) or {}
                        if isinstance(deps, dict):
                            for pkg, ver in deps.items():
                                if pkg in AI_SDK_PACKAGES and isinstance(ver, str):
                                    add("library", pkg, ver.lstrip("^~>=< "), f"ai-sdk:{AI_SDK_PACKAGES[pkg]}", rel)
                except json.JSONDecodeError:
                    pass
            continue
        if path.suffix.lower() not in TEXT_EXTS or rel.startswith(".github/scripts/"):
            continue
        txt = safe_read_text(path)
        if not txt:
            continue
        for idx, line in enumerate(txt.splitlines(), 1):
            if len(line) > 500:
                continue
            for family, pat in AI_MODEL_PATTERNS:
                m = pat.search(line)
                if m:
                    model_id = m.group(1)
                    add("machine-learning-model", model_id, family, f"model-reference:{family}", rel, idx)

    items.sort(key=lambda c: (c["type"], c["name"]))
    return items


def collect_cbom_components(repo_dir: pathlib.Path, files: Sequence[pathlib.Path], git_hash_algo: str) -> List[dict]:
    items: List[dict] = []
    seen_algos: Set[str] = set()

    # Always record the repository's Git object hash algorithm itself
    git_lvl = 2 if git_hash_algo == "sha256" else 0
    git_pqc = "quantum-safe-level-2" if git_hash_algo == "sha256" else "classical-git-sha1"
    items.append({
        "type": "cryptographic-asset",
        "bom-ref": "crypto-git-object-hash",
        "name": f"Git-Object-Hash-{git_hash_algo.upper()}",
        "cryptoProperties": {
            "assetType": "algorithm",
            "algorithmProperties": {
                "primitive": "hash",
                "parameterSetIdentifier": "256" if git_hash_algo == "sha256" else "160",
                "nistQuantumSecurityLevel": git_lvl,
            },
        },
        "properties": [{"name": "axonwall:pqc-status", "value": git_pqc}],
    })
    seen_algos.add(f"Git-Object-Hash-{git_hash_algo.upper()}")

    for path in files:
        rel = path.relative_to(repo_dir).as_posix()
        ext = path.suffix.lower()

        if ext in {".crt", ".cer", ".pub", ".asc", ".gpg"}:
            digest = sha256_file(path)
            items.append({
                "type": "cryptographic-asset",
                "bom-ref": f"crypto-key-{len(items) + 1}",
                "name": rel,
                "hashes": [{"alg": "SHA-256", "content": digest}],
                "cryptoProperties": {
                    "assetType": "certificate" if ext in {".crt", ".cer"} else "related-crypto-material",
                },
                "properties": [
                    {"name": "axonwall:material-kind", "value": "public-certificate" if ext in {".crt", ".cer"} else "public-key-or-keyring"},
                    {"name": "axonwall:source", "value": rel},
                ],
            })
            continue

        if ext not in TEXT_EXTS or rel.startswith(".github/scripts/"):
            continue
        txt = safe_read_text(path)
        if not txt:
            continue
        for idx, line in enumerate(txt.splitlines(), 1):
            if len(line) > 500:
                continue
            for name, prim, param, qlevel, pqc_status, pat in CRYPTO_RULES:
                if name in seen_algos:
                    continue
                if pat.search(line):
                    seen_algos.add(name)
                    items.append({
                        "type": "cryptographic-asset",
                        "bom-ref": f"crypto-alg-{len(items) + 1}",
                        "name": name,
                        "cryptoProperties": {
                            "assetType": "algorithm",
                            "algorithmProperties": {
                                "primitive": prim,
                                "parameterSetIdentifier": param,
                                "nistQuantumSecurityLevel": qlevel,
                            },
                        },
                        "properties": [{"name": "axonwall:pqc-status", "value": pqc_status}],
                        "evidence": {"occurrences": [{"location": f"{rel}:{idx}"}]},
                    })

    items.sort(key=lambda c: c["name"])
    return items


def cdx_envelope(repo_name: str, commit_sha: str, tree_sha: str, git_hash_algo: str, commit_ts: str, components: List[dict], bom_kind: str, extra_props: Optional[List[dict]] = None) -> dict:
    props = [
        {"name": "axonwall:repository", "value": repo_name},
        {"name": "axonwall:bom-kind", "value": bom_kind},
        {"name": "axonwall:git-commit", "value": commit_sha},
        {"name": "axonwall:git-tree", "value": tree_sha},
        {"name": "axonwall:git-hash-algorithm", "value": git_hash_algo},
    ]
    if extra_props:
        props.extend(extra_props)
    return {
        "$schema": "http://cyclonedx.org/schema/bom-1.6.schema.json",
        "bomFormat": "CycloneDX",
        "specVersion": "1.6",
        "serialNumber": f"urn:uuid:{hashlib.sha256(f'{repo_name}:{bom_kind}:{commit_sha}'.encode()).hexdigest()[:8]}-{commit_sha[:4]}-4{commit_sha[4:7]}-a{commit_sha[7:10]}-{commit_sha[10:22].ljust(12, '0')}",
        "version": 1,
        "metadata": {
            "timestamp": commit_ts,
            "tools": {"components": [{"type": "application", "name": "axonwall-tri-bom-generator", "version": "1.0.0"}]},
            "component": {
                "type": "application",
                "name": repo_name,
                "version": commit_sha[:12],
                "properties": props,
            },
        },
        "components": components,
    }


def spdx_envelope(repo_name: str, commit_sha: str, commit_ts: str, components: List[dict]) -> dict:
    packages = []
    rels = []
    root_id = "SPDXRef-DOCUMENT"
    repo_spdx_id = spdx_id(f"repo-{repo_name}")
    packages.append({
        "name": repo_name,
        "SPDXID": repo_spdx_id,
        "versionInfo": commit_sha[:12],
        "downloadLocation": f"git+https://github.com/{repo_name}@{commit_sha}",
        "filesAnalyzed": False,
    })
    rels.append({"spdxElementId": root_id, "relationshipType": "DESCRIBES", "relatedSpdxElement": repo_spdx_id})

    for idx, comp in enumerate(components, 1):
        pid = spdx_id(f"{idx}-{comp['name']}")
        pkg: dict = {
            "name": comp["name"],
            "SPDXID": pid,
            "versionInfo": comp.get("version") or "NOASSERTION",
            "downloadLocation": "NOASSERTION",
            "filesAnalyzed": False,
        }
        if comp.get("purl"):
            pkg["externalRefs"] = [{
                "referenceCategory": "PACKAGE-MANAGER",
                "referenceType": "purl",
                "referenceLocator": comp["purl"],
            }]
        if comp.get("hashes"):
            pkg["checksums"] = [{"algorithm": "SHA256", "checksumValue": comp["hashes"][0]["content"]}]
        packages.append(pkg)
        rels.append({"spdxElementId": repo_spdx_id, "relationshipType": "DEPENDS_ON", "relatedSpdxElement": pid})

    return {
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": root_id,
        "name": f"{repo_name}@{commit_sha}",
        "documentNamespace": f"https://github.com/{repo_name}/attestations/spdx/{commit_sha}",
        "creationInfo": {
            "created": commit_ts,
            "creators": ["Tool: axonwall-tri-bom-generator-1.0.0"],
        },
        "packages": packages,
        "relationships": rels,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Generate commit-bound Software BOM, AI BOM, and Crypto BOM")
    ap.add_argument("--repo-dir", default=".")
    ap.add_argument("--repo-name", default="")
    ap.add_argument("--output-dir", required=True)
    ap.add_argument("--summary-file", default="")
    ap.add_argument("--allow-private-key-findings", action="store_true")
    args = ap.parse_args()

    repo_dir = pathlib.Path(args.repo_dir).resolve()
    out_dir = pathlib.Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    commit_sha = run_git(repo_dir, ["rev-parse", "HEAD"])
    tree_sha = run_git(repo_dir, ["rev-parse", "HEAD^{tree}"])
    git_hash_algo = run_git(repo_dir, ["rev-parse", "--show-object-format"])
    commit_ts = run_git(repo_dir, ["show", "-s", "--format=%cI", "HEAD"])
    repo_name = args.repo_name or os.environ.get("GITHUB_REPOSITORY") or repo_dir.name

    files = iter_tracked_files(repo_dir)
    pk_hits = detect_committed_private_keys(repo_dir, files)
    if pk_hits and not args.allow_private_key_findings:
        print(f"[!] FAIL-CLOSED: detected committed private key material: {', '.join(pk_hits)}", file=sys.stderr)
        return 2

    sbom_comps, eco_counts = collect_sbom_components(repo_dir, files)
    aibom_comps = collect_aibom_components(repo_dir, files)
    cbom_comps = collect_cbom_components(repo_dir, files, git_hash_algo)
    ai_posture = "active-ai-components" if aibom_comps else "deterministic-zero-ai"

    p_sbom_cdx = out_dir / f"sbom-{commit_sha}.cdx.json"
    p_sbom_spdx = out_dir / f"sbom-{commit_sha}.spdx.json"
    p_aibom_cdx = out_dir / f"aibom-{commit_sha}.cdx.json"
    p_cbom_cdx = out_dir / f"cbom-{commit_sha}.cdx.json"
    p_manifest = out_dir / f"bom-manifest-{commit_sha}.json"
    p_stmt = out_dir / f"bom-statement-{commit_sha}.intoto.jsonl"
    p_sums = out_dir / f"SHA256SUMS-{commit_sha}.txt"

    p_sbom_cdx.write_text(json.dumps(cdx_envelope(repo_name, commit_sha, tree_sha, git_hash_algo, commit_ts, sbom_comps, "sbom"), indent=2) + "\n", encoding="utf-8")
    p_sbom_spdx.write_text(json.dumps(spdx_envelope(repo_name, commit_sha, commit_ts, sbom_comps), indent=2) + "\n", encoding="utf-8")
    p_aibom_cdx.write_text(json.dumps(cdx_envelope(repo_name, commit_sha, tree_sha, git_hash_algo, commit_ts, aibom_comps, "aibom", [{"name": "ai:posture", "value": ai_posture}]), indent=2) + "\n", encoding="utf-8")
    p_cbom_cdx.write_text(json.dumps(cdx_envelope(repo_name, commit_sha, tree_sha, git_hash_algo, commit_ts, cbom_comps, "cbom"), indent=2) + "\n", encoding="utf-8")

    bom_files = [p_sbom_cdx, p_sbom_spdx, p_aibom_cdx, p_cbom_cdx]
    artifacts = [{"name": p.name, "sha256": sha256_file(p), "bytes": p.stat().st_size} for p in bom_files]

    manifest = {
        "schemaVersion": 1,
        "repository": repo_name,
        "commitSha": commit_sha,
        "treeSha": tree_sha,
        "gitHashAlgorithm": git_hash_algo,
        "commitTimestamp": commit_ts,
        "counts": {
            "sbomComponents": len(sbom_comps),
            "sbomByEcosystem": eco_counts,
            "aibomComponents": len(aibom_comps),
            "aiPosture": ai_posture,
            "cbomAssets": len(cbom_comps),
        },
        "artifacts": artifacts,
    }
    p_manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    statement = {
        "_type": "https://in-toto.io/Statement/v1",
        "subject": [
            {
                "name": f"git+https://github.com/{repo_name}@{commit_sha}",
                "digest": {"gitCommit": commit_sha, "gitTree": tree_sha},
            },
            *[
                {"name": a["name"], "digest": {"sha256": a["sha256"]}}
                for a in artifacts
            ],
        ],
        "predicateType": "https://axonwall.com/attestations/tri-bom/v1",
        "predicate": {
            "repository": repo_name,
            "gitHashAlgorithm": git_hash_algo,
            "commitTimestamp": commit_ts,
            "aiPosture": ai_posture,
            "counts": manifest["counts"],
        },
    }
    p_stmt.write_text(json.dumps(statement, separators=(",", ":")) + "\n", encoding="utf-8")

    sums_lines = [f"{sha256_file(p)}  {p.name}" for p in [*bom_files, p_manifest, p_stmt]]
    p_sums.write_text("\n".join(sums_lines) + "\n", encoding="utf-8")

    gh_env = os.environ.get("GITHUB_ENV")
    if gh_env:
        with open(gh_env, "a", encoding="utf-8") as ef:
            ef.write(f"COMMIT_SHA={commit_sha}\n")
            ef.write(f"GIT_HASH_ALGO={git_hash_algo}\n")
            ef.write(f"OUT_DIR={out_dir}\n")

    if args.summary_file:
        eco_str = ", ".join(f"`{k}`: {v}" for k, v in sorted(eco_counts.items())) or "none detected"
        summary = (
            f"## Commit-Signed Tri-BOM Summary (`{repo_name}`)\n\n"
            f"| Field | Value |\n| --- | --- |\n"
            f"| Commit | `{commit_sha}` (`{git_hash_algo}`) |\n"
            f"| Tree | `{tree_sha}` |\n"
            f"| Software BOM | **{len(sbom_comps)}** components ({eco_str}) |\n"
            f"| AI BOM | **{len(aibom_comps)}** components (`{ai_posture}`) |\n"
            f"| Crypto BOM | **{len(cbom_comps)}** cryptographic assets |\n"
            f"| Artifact | `boms-{commit_sha}` |\n\n"
            f"### Verify\n```bash\n"
            f"sha256sum -c SHA256SUMS-{commit_sha}.txt\n"
            f"cosign verify-blob --bundle bom-statement-{commit_sha}.intoto.jsonl.sigstore.json \\\n"
            f"  --certificate-oidc-issuer https://token.actions.githubusercontent.com \\\n"
            f"  --certificate-identity-regexp '^https://github.com/{repo_name}/' \\\n"
            f"  bom-statement-{commit_sha}.intoto.jsonl\n```\n"
        )
        with open(args.summary_file, "a", encoding="utf-8") as sf:
            sf.write(summary)

    print(f"[✓] Generated Tri-BOM for {repo_name}@{commit_sha} ({git_hash_algo}): SBOM={len(sbom_comps)}, AI-BOM={len(aibom_comps)} ({ai_posture}), CBOM={len(cbom_comps)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
