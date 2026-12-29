# Runbook: a meetings certificate is not renewing

`meetings-gw`, `stt-gw` and `tts-gw.hivecommons.dev` are served with 90-day Let's Encrypt
certificates that cert-manager renews about 30 days before they expire
([deploy/lke](../deploy/lke/README.md)). A failed renewal shows nothing wrong in the service
until the certificate expires. The weekly
[quorum-cert-expiry](../.github/workflows/quorum-cert-expiry.yml) run is the alert: it fails, and
sends you here, once a host has under 21 days left, serves a certificate that does not verify, or
does not answer.

## Who is affected

Every hive using the central meetings service. Once a certificate expires, quorum refuses the
connection: Vexa meetings (`meetings-gw`), transcription (`stt-gw`) or speech (`tts-gw`) fail.

## Check

No cluster access needed. A host listed as `RENEW` has less than 21 days left, so its renewal
is already overdue (an unreachable host is listed too). The scheduled check runs a stricter
version of this ([cert-expiry-check.sh](../.github/scripts/cert-expiry-check.sh)), which also lists
a host whose certificate does not verify for its name:

```sh
for h in meetings-gw stt-gw tts-gw; do
  echo | openssl s_client -connect "$h.hivecommons.dev:443" -servername "$h.hivecommons.dev" 2>/dev/null |
    openssl x509 -noout -enddate -checkend $((21 * 86400)) || echo "RENEW $h"
done
```

[quorum-cert-expiry](../.github/workflows/quorum-cert-expiry.yml) runs it every Monday. After
every `install.sh`, dispatch that workflow (Actions, quorum-cert-expiry, Run workflow) or run the
command above.

## Diagnose

```sh
kubectl --context hive-ci -n meetings get issuer,certificate,certificaterequest,order,challenge
kubectl --context hive-ci -n meetings describe challenge
kubectl --context hive-ci -n meetings get events --sort-by=.lastTimestamp
kubectl --context hive-ci -n meetings describe resourcequota meetings-quota
```

- `exceeded quota: meetings-quota ... services.nodeports`: the solver's Service was refused.
  See [NodePort refused by the quota](#nodeport-refused-by-the-quota).
- `exceeded quota: meetings-quota ... pods`: meeting bots hold every pod slot. The solver gets
  one when a meeting ends.
- Anything else: the challenge's `Reason` names it. Check that the host still resolves to the
  ingress-nginx load balancer and that the Issuer `meetings-letsencrypt` is `Ready`.

## NodePort refused by the quota

The Ingress is still using an issuer whose solver creates NodePort Services. Do not raise the
quota: ingress-nginx does not need a NodePort. Confirm that each Ingress names only the Issuer
`meetings-letsencrypt`, and that its solver uses `ClusterIP`:

```sh
kubectl --context hive-ci -n meetings get ingress meetings-gw meetings-stt meetings-tts \
  -o custom-columns='NAME:.metadata.name,ISSUER:.metadata.annotations.cert-manager\.io/issuer,CLUSTER-ISSUER:.metadata.annotations.cert-manager\.io/cluster-issuer'
kubectl --context hive-ci -n meetings get issuer meetings-letsencrypt \
  -o jsonpath='{.spec.acme.solvers[*].http01.ingress.serviceType}{"\n"}'
```

`CLUSTER-ISSUER` must be `<none>` and the service type `ClusterIP`. If either differs, the cluster
does not match [deploy/lke](../deploy/lke/README.md): re-run its `install.sh`. If an Ingress still
has the old annotation after that, remove it:

```sh
kubectl --context hive-ci -n meetings annotate ingress <name> cert-manager.io/cluster-issuer-
```

## After merge

Merging the change to the namespaced Issuer does not update the running cluster. Once, before the
renewal date (around 2027-01-31), an operator:

1. Re-runs [`deploy/lke/install.sh`](../deploy/lke/README.md#install--upgrade).
2. Confirms, with the first command above, that each Ingress has only the
   `cert-manager.io/issuer` annotation.
3. Watches the three Certificates become `Ready`. Changing the issuer makes cert-manager re-issue
   at once; the current certificates keep serving until the new ones are stored.

   ```sh
   kubectl --context hive-ci -n meetings get certificate -w
   ```

4. Runs [Check](#check). Each `notAfter` should now be about 90 days away.
