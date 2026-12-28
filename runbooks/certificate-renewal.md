# Runbook: a meetings certificate is not renewing

`meetings-gw`, `stt-gw` and `tts-gw.hivecommons.dev` are served with 90-day Let's Encrypt
certificates that cert-manager renews about 30 days before they expire
([deploy/lke](../deploy/lke/README.md)). Nothing alerts on a failed renewal, and nothing is
visibly wrong until the certificate expires.

## Who is affected

Every hive using the central meetings service. Once a certificate expires, quorum refuses the
connection: Vexa meetings (`meetings-gw`), transcription (`stt-gw`) or speech (`tts-gw`) fail.

## Check

No cluster access needed. A host listed as `RENEW` has less than 21 days left, so its renewal
is already overdue (an unreachable host is listed too):

```sh
for h in meetings-gw stt-gw tts-gw; do
  echo | openssl s_client -connect "$h.hivecommons.dev:443" -servername "$h.hivecommons.dev" 2>/dev/null |
    openssl x509 -noout -enddate -checkend $((21 * 86400)) || echo "RENEW $h"
done
```

Nothing runs this on a schedule, so run it after every `install.sh` and at least every two weeks.

## Diagnose

```sh
kubectl --context hive-ci -n meetings get certificate,certificaterequest,order,challenge
kubectl --context hive-ci -n meetings describe challenge
kubectl --context hive-ci -n meetings get events --sort-by=.lastTimestamp
kubectl --context hive-ci -n meetings describe resourcequota meetings-quota
```

- `exceeded quota: meetings-quota ... services.nodeports`: the solver's Service was refused.
  See [Fix the quota](#fix-the-quota).
- `exceeded quota: meetings-quota ... pods`: meeting bots hold every pod slot. The solver gets
  one when a meeting ends.
- Anything else: the challenge's `Reason` names it. Check that the host still resolves to the
  ingress-nginx load balancer and that the ClusterIssuer `letsencrypt` is `Ready`.

## Fix the quota

A cluster installed before the quota allowed solver NodePorts still has 0:

```sh
kubectl --context hive-ci -n meetings patch resourcequota meetings-quota \
  --type merge -p '{"spec":{"hard":{"services.nodeports":"3"}}}'
```

cert-manager retries with a growing delay. Watch the challenges, then run [Check](#check) again.
To retry at once, use `cmctl renew --context hive-ci -n meetings <certificate>`.
