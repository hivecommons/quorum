# deploy/base and the environment overlays

The repo keeps one shared stack for the meeting service (Vexa control plane via helm, plus the
manifests here: storage, transcription, TTS, web search, namespace policy) deployed to two
clusters that differ only in values. Until #220 it did that with two hand-copied trees,
`deploy/hive-oke` and `deploy/lke`, and every shared fix had to be copied between them - and the
misses were found one drift bug at a time (#112, #115, #142). The trees are now a kustomize
base plus per-environment overlays, so a shared fix lands once:

```
deploy/base/          the shared stack: manifests, helm values, installer, smoke test
deploy/hive-oke/      the OKE overlay: patches (storage class, GPU sizing, CPU Service
                      selectors) + the CPU realtime/TTS fallback tiers + mail/
deploy/lke/           the LKE overlay: patches (storage class, memory ceiling, ingress-nginx
                      admission) + the public endpoints + the retention sweeper
```

What lives where:

- `deploy/base/*.yaml` - the manifests every environment applies. `kustomization.yaml` lists
  them; render an environment with `kubectl kustomize deploy/<env>`. `prepull.yaml` is not a
  resource: `install.sh` templates `__BOT_IMAGE__` / `__NODE_SELECTOR__` into it with sed (from
  the merged helm values) before applying.
- `deploy/base/values.yaml` - the shared helm values, everything both clusters agree on. Each
  environment's `values.yaml` carries only its differences (node arch, storage classes) and is
  layered over the base (`helm -f base -f env`; the environment wins per key).
- `deploy/base/install.sh` - the shared installer. An environment's `install.sh` execs it with
  the environment directory; it renders that environment's kustomization, applies it in stages
  (realtime transcription tier ready before the Service that selects it), runs the helm release
  over the layered values, and applies whatever else the environment renders.
- `deploy/base/smoke.sh` + `smoke_api.py` - the smoke test; takes `KUBE_CONTEXT` (required) and
  `TENANT` from the environment.

An environment overlay is a `kustomization.yaml` over `../base` plus only what differs:
strategic-merge patches for per-cluster values (storage classes, replica counts, resource
ceiling, Service selectors), whole extra resources for pieces one cluster has and the other
does not (the CPU fallback tiers on hive-oke; the public endpoints and retention sweeper on
lke), and its own `values.yaml` for the helm layer. `test/deploy-render.test.ts` renders both
overlays (skipped when kubectl is absent) and pins the per-environment facts, and CI renders
both on every push, so an overlay that stops rendering or silently drops a patch fails the
build instead of drifting.

Adding a third environment means a new directory with a `kustomization.yaml` over `../base`, a
`values.yaml`, an `install.sh` wrapper and a README - not a copy of the tree.
