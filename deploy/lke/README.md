# Central meetings service on LKE (hive-ci)

The one central Vexa service for Quorum, serving **every hive spoke on every cluster**:
spokes carry quorum inside their own pods and point `QUORUM_VEXA_URL`,
`QUORUM_TRANSCRIBE_URL` and `QUORUM_TTS_URL` at its public endpoints. Cluster
placement is worth ~0.1-0.2 s per turn (text and control cross clusters; audio never
does - the bots live here with the Whisper and Kokoro tiers). Measured 2026-12-02 with
real speech on the GPU node: ASR 0.07-0.09 s per 3.6 s clip (Ampere A1 CPU tiers:
0.45-0.9 s), TTS 0.08-0.11 s a line (CPU: 0.7-3 s).

| Piece               | What                                                                                                                                                                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cluster / namespace | LKE `hive-ci` (us-ord), `meetings`                                                                                                                                                                                                                                      |
| GPU                 | Node pool `g2-gpu-rtx4000a1-s` (RTX 4000 Ada, $0.52/hr, tainted `meetings-gpu=true:NoSchedule`, labelled `hivecommons.org/meetings-gpu=true`); NVIDIA device plugin v0.17.3 in kube-system                                                                              |
| Endpoints           | `https://meetings-gw` (gateway), `https://stt-gw` (realtime transcription), `https://tts-gw` (Kokoro) `.hivecommons.dev` - ingress-nginx + cert-manager (ClusterIssuer `letsencrypt`); what each backs and what protects it is under "Public endpoints and credentials" |
| Realtime ASR        | Deployment `vexa-transcription-rt-gpu` (CUDA image, base.en baked in, float16), Service `vexa-transcription`                                                                                                                                                            |
| Batch ASR           | Deployment `vexa-transcription` (`small`, beam 5, CPU) behind `vexa-transcription-batch`                                                                                                                                                                                |
| TTS                 | Deployment `vexa-tts-gpu` (kokoro-fastapi-gpu v0.10.0) behind `vexa-tts`                                                                                                                                                                                                |
| Retention           | Nothing is stored (see below): hive's HandOff moves the transcript to the hive that used Betty and erases it upstream; `retention.yaml` sweeps whatever that path misses after 7 days                                                                                   |

## Public endpoints and credentials

`ingress.yaml` holds all three Ingresses. They share the ingress-nginx load balancer and
take their certificates from cert-manager (ClusterIssuer `letsencrypt`), and they differ
in what they front and in which credential the backing service checks:

| Host                          | Backs                             | Credential (header `X-API-Key`)                                                                     |
| ----------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `meetings-gw.hivecommons.dev` | Service `vexa-gateway:8000`       | the tenant key in Secret `vexa-tenant-<name>` (scopes `bot`, `tx`), one per consuming hive          |
| `stt-gw.hivecommons.dev`      | Service `vexa-transcription:8000` | `TRANSCRIPTION_SERVICE_TOKEN` from Secret `vexa-admin` (`transcription.yaml`)                       |
| `tts-gw.hivecommons.dev`      | Service `vexa-tts:8880`           | `TTS_API_TOKEN` from Secret `vexa-tts` (`tts.yaml`), the same value meeting-api hands to voice bots |

So a spoken turn carries two credentials: the tenant key for `meetings-gw`, and the
transcription and TTS service tokens for `stt-gw` and `tts-gw`. Quorum reads the latter
two from the files named by `QUORUM_TRANSCRIBE_TOKEN_FILE` and `QUORUM_TTS_TOKEN_FILE`;
they are the same secrets kept in the consuming hive's keystore. `betty-sim` sends the
TTS token as `TTS_TOKEN`.

The transcription and TTS Services carry no NetworkPolicy because the namespace has no
default-deny, so ingress-nginx reaches them directly. If a default-deny is added, each
needs an ingress rule from the ingress-nginx namespace (the gateway's is in
`policy.yaml`).

## The one GPU, two services

The node has one GPU. The transcription pod holds the `nvidia.com/gpu` claim; the TTS
pod runs **without** a device claim - LKE installs the NVIDIA drivers so CUDA is visible
to every container on the node (verified: Kokoro loads and warms on `cuda`). Whisper
bursts are tens of milliseconds and Kokoro sub-second; they interleave fine. The
device-plugin time-slicing config was tried and rejected (its config broke non-GPU
nodes); do not re-add it without testing that.

## Aging policy

Betty stores nothing long-term. When a meeting ends, hive's HandOff delivers the
transcript and notes to the consuming hive's inbox and erases the meeting upstream
(quorum `meeting.delete`); a daily CronJob (`retention.yaml`, 03:17 UTC) deletes
anything still older than 7 days through the same gateway route, as defense in depth.
Raw audio is never recorded (`capture_signal` off fleet-wide), so there is no recording
store to age: what transfers to the hive is the transcript.

## Install / upgrade

```bash
KUBE_CONTEXT=hive-ci VEXA_CHART=/path/to/hivecommons-vexa/deploy/helm/charts/vexa ./install.sh
```

Same flow as `deploy/hive-oke` (see that README for the chart, secrets and tenant
mechanics): namespace, secrets (created once, never rotated), policy + quota,
versitygw, transcription (GPU realtime first), TTS, searxng, prepull, the helm release,
capture-signal off, the tenant - plus the three public endpoint ingresses (`ingress.yaml`)
and the retention sweeper.
Differences from hive-oke: `linode-block-storage` storage class, all-amd64 node
selectors, the gateway NetworkPolicy also admits the `ingress-nginx` namespace
(calico enforces NetworkPolicy; flannel on hive-oke does not), the ResourceQuota
allows 2 NodePorts (the cert-manager HTTP-01 solver creates a transient NodePort
service; a 0 quota blocks certificate issuance), and the GPU tiers are the selected
Services rather than pending fallbacks.

The spoke-side wiring (per consuming hive): `HIVE_MEETINGS_VEXA_URL`,
`HIVE_MEETINGS_TRANSCRIBE_URL`, `HIVE_MEETINGS_TTS_URL` pointing at the three
endpoints above, the tenant key from Secret `vexa-tenant-<name>`, and the
transcription + TTS service tokens in the hive's keystore.
