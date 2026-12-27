# The eBPF Sensors on a real cluster: k3s in a NixOS VM whose kernel has BTF, with AppArmor on
# and Pod Security at `baseline`. It applies deploy/kubernetes as it is, with the images it pins.
#
#   nix build .#kubernetes-test -L        # needs KVM, about 4 GB of memory
#
# The result holds seen.json, everything the Sensors sent to rat.
{
  testers,
  lib,
  dockerTools,
  buildGoModule,
  nodejs-slim_26,
  writeText,
}:
let
  pull =
    name: tag: imageDigest: hash:
    dockerTools.pullImage {
      imageName = "docker.io/${name}";
      finalImageTag = tag;
      inherit imageDigest hash;
    };
  sensorImages = [
    (pull "otel/ebpf-instrument" "v1.0.0"
      "sha256:a68d70e934260f72540f157ccf4fb4adfa38f11de060d7d905696dad6a3fca02"
      "sha256-fh/D1NbykNUINTonFL/yeBYPfabMyIBGaG+ql5/Ws5k="
    )
    (pull "otel/opentelemetry-collector-k8s" "0.166.0"
      "sha256:63bcccd12e33bc33eccd8b2d207463c983fd1b452c7c6f02d6cb9758c5d553b7"
      "sha256-7FERh4om5V78ohaEXq+6W+kFc546azR1oRXNW4ngJl4="
    )
    (pull "otel/opentelemetry-collector-ebpf-profiler" "0.166.0"
      "sha256:77e3961436c096c505f9cf551a8b612cd56e5333bfb56adba5f1b22a2bde425d"
      "sha256-8UWrGVenM8Hf5FGTvX5zQRQ3maDYTbkjzZo9NGadx6s="
    )
  ];

  api = buildGoModule {
    pname = "api";
    version = "0";
    src = ./kubernetes-test;
    vendorHash = null;
    env.CGO_ENABLED = "0";
  };
  # The two Sensors run what a product really ships: Node and a static Go binary.
  productImage = dockerTools.buildLayeredImage {
    name = "test.local/product";
    tag = "local";
    contents = [
      nodejs-slim_26
      api
    ];
    extraCommands = "mkdir app && cp ${./kubernetes-test}/*.js app/";
  };

  service =
    {
      name,
      command,
      namespace ? "shop",
      port ? 8080,
      env ? { },
      labels ? {
        "slopkit.dev/stalker" = "true";
      },
    }:
    [
      {
        apiVersion = "apps/v1";
        kind = "Deployment";
        metadata = { inherit name namespace; };
        spec = {
          selector.matchLabels.app = name;
          template = {
            metadata.labels = {
              app = name;
            }
            // labels;
            spec.containers = [
              {
                inherit name command;
                image = "test.local/product:local";
                imagePullPolicy = "Never";
                env = lib.mapAttrsToList (name: value: { inherit name value; }) env;
                securityContext = {
                  runAsUser = 1000;
                  runAsNonRoot = true;
                  allowPrivilegeEscalation = false;
                  capabilities.drop = [ "ALL" ];
                  seccompProfile.type = "RuntimeDefault";
                };
              }
            ];
          };
        };
      }
      {
        apiVersion = "v1";
        kind = "Service";
        metadata = { inherit name namespace; };
        spec = {
          selector.app = name;
          ports = [ { inherit port; } ];
        };
      }
    ];
  manifest = writeText "product.json" (
    builtins.toJSON {
      apiVersion = "v1";
      kind = "List";
      items =
        map
          (name: {
            apiVersion = "v1";
            kind = "Namespace";
            metadata = { inherit name; };
          })
          [
            "shop"
            "hunt"
          ]
        ++ service {
          name = "rat";
          namespace = "hunt";
          port = 7410;
          command = [
            "/bin/node"
            "/app/rat.js"
          ];
          labels = { };
        }
        ++ service {
          name = "web";
          command = [
            "/bin/node"
            "/app/web.js"
          ];
          env.API = "http://api.shop:8080";
        }
        ++ service {
          name = "api";
          command = [ "/bin/api" ];
          env.STORE = "http://store.shop:8080";
        }
        ++ service {
          name = "store";
          command = [
            "/bin/node"
            "/app/web.js"
          ];
        }
        ++ service {
          name = "unlabelled";
          command = [
            "/bin/node"
            "/app/web.js"
          ];
          labels = { };
        };
    }
  );

  podSecurity = writeText "admission.json" (
    builtins.toJSON {
      apiVersion = "apiserver.config.k8s.io/v1";
      kind = "AdmissionConfiguration";
      plugins = [
        {
          name = "PodSecurity";
          configuration = {
            apiVersion = "pod-security.admission.config.k8s.io/v1";
            kind = "PodSecurityConfiguration";
            defaults = {
              enforce = "baseline";
              enforce-version = "latest";
            };
            exemptions.namespaces = [ "kube-system" ];
          };
        }
      ];
    }
  );
in
testers.runNixOSTest {
  name = "stalker-kubernetes";
  nodes.machine =
    { config, pkgs, ... }:
    {
      virtualisation = {
        cores = 4;
        memorySize = 4096;
        diskSize = 8192;
      };
      security.apparmor = {
        enable = true;
        # What containerd's default profile includes.
        packages = [ pkgs.apparmor-profiles ];
        includes."tunables/global" = ''
          include "${pkgs.apparmor-profiles}/etc/apparmor.d/tunables/global"
        '';
      };
      # Where containerd looks for it; without it containers run unconfined.
      systemd.tmpfiles.rules = [
        "L+ /sbin/apparmor_parser - - - - ${lib.getExe' pkgs.apparmor-parser "apparmor_parser"}"
      ];
      systemd.services.k3s = {
        path = [ pkgs.apparmor-parser ];
        after = [
          "systemd-tmpfiles-setup.service"
          "apparmor.service"
        ];
      };
      networking.firewall.enable = false;
      environment.systemPackages = [ pkgs.kubectl ];
      environment.sessionVariables.KUBECONFIG = "/etc/rancher/k3s/k3s.yaml";
      services.k3s = {
        enable = true;
        images = [
          config.services.k3s.package.airgap-images
          productImage
        ]
        ++ sensorImages;
        disable = [
          "local-storage"
          "metrics-server"
          "servicelb"
          "traefik"
        ];
        extraFlags = [ "--kube-apiserver-arg=admission-control-config-file=${podSecurity}" ];
      };
    };

  testScript = ''
    import json, time

    TRACE = "0af7651916cd43dd8448eb211c80319c"

    def ip(service, namespace="shop"):
        return machine.succeed(f"kubectl -n {namespace} get svc {service} -o jsonpath='{{.spec.clusterIP}}'").strip()

    def seen(path):
        return [r for r in json.loads(machine.succeed(f"curl -sSf http://{rat}:7410/seen")) if r["path"] == path]

    def value(v):
        return next(iter(v.values())) if v else None

    def attrs(item):
        return {a["key"]: value(a["value"]) for a in item.get("attributes", [])}

    def spans():
        return [
            {**s, "attrs": attrs(s)}
            for r in seen("/v1/traces") if r["status"] == 200
            for rs in r["body"]["resourceSpans"]
            for ss in rs["scopeSpans"]
            for s in ss["spans"]
        ]

    def until(check, seconds=60):
        """Repeats a check until it passes; its last error is the failure."""
        deadline = time.time() + seconds
        while True:
            try:
                return check()
            except Exception as error:
                if time.time() > deadline:
                    raise error
                time.sleep(2)

    with subtest("the kernel has BTF"):
        machine.succeed("test -e /sys/kernel/btf/vmlinux")
        print(machine.succeed("uname -r; cat /proc/sys/kernel/{unprivileged_bpf_disabled,perf_event_paranoid,kptr_restrict}"))

    with subtest("the product, rat and both Sensors start"):
        machine.wait_until_succeeds("kubectl wait --for=condition=Ready node --all --timeout=5s", timeout=300)
        machine.succeed("kubectl apply -f ${manifest}")
        machine.succeed("kubectl -n kube-system rollout status deploy/coredns --timeout=120s >&2")
        machine.succeed("kubectl -n shop rollout status deploy --timeout=120s >&2")
        machine.succeed("kubectl -n hunt rollout status deploy --timeout=120s >&2")
        machine.succeed("kubectl apply -k ${../deploy/kubernetes}")
        try:
            machine.succeed("kubectl -n stalker rollout status ds/stalker-obi --timeout=120s >&2")
            machine.succeed("kubectl -n stalker rollout status ds/stalker-profiler --timeout=120s >&2")
        finally:
            machine.execute("sleep 5; kubectl -n stalker get pods -o wide >&2; kubectl -n stalker describe pods >&2; for c in obi otelcol; do kubectl -n stalker logs ds/stalker-obi -c $c --tail=40 >&2; done; kubectl -n stalker logs ds/stalker-profiler --tail=40 >&2")
        rat = ip("rat", "hunt")

    def logs():
        machine.execute("for c in obi otelcol; do kubectl -n stalker logs ds/stalker-obi -c $c --tail=60 >&2; done; kubectl -n stalker logs ds/stalker-profiler --tail=30 >&2")

    def step(number, service="web"):
        return machine.succeed(
            f"curl -sSf -H 'traceparent: 00-{TRACE}-b7ad6b7169203331-01'"
            f" -H 'baggage: other=1,hunt.scenario=checkout,hunt.step={number}' http://{ip(service)}:8080/"
        )

    try:
        with subtest("OBI makes spans of a zero-code product, with the Request Key"):
            def request_key():
                answer = step(1)
                print(answer)
                time.sleep(3)
                keyed = [s for s in spans() if s["attrs"].get("stalker.request_key") == "hunt.scenario=checkout,hunt.step=1"]
                assert keyed, [(s["name"], s["attrs"]) for s in spans()][:5]
                return keyed
            span = until(request_key, 120)[-1]
            print(json.dumps(span, indent=1))
            assert span["traceId"] == TRACE, span
            assert span["attrs"]["service.name"] == "web" and span["attrs"]["k8s.namespace.name"] == "shop", span
            assert span["attrs"]["k8s.pod.name"].startswith("web-"), span
            assert "baggage" not in json.dumps(span), span

        with subtest("one trace id crosses Node, Go and Node"):
            def one_trace():
                answer = step(2)
                print(answer)
                assert TRACE in answer, answer
                time.sleep(3)
                services = {s["attrs"].get("service.name") for s in spans() if s["traceId"] == TRACE}
                assert services >= {"web", "api", "store"}, services
            until(one_trace, 90)

        with subtest("a pod without the label has no spans"):
            machine.succeed(f"curl -sSf http://{ip('unlabelled')}:8080/store")
            time.sleep(3)
            assert not [s for s in spans() if s["attrs"].get("service.name") == "unlabelled"]

        with subtest("the profiler names functions, and the Deployment they ran in"):
            def profiled():
                machine.succeed(f"curl -sSf http://{ip('web')}:8080/burn & curl -sSf http://{ip('api')}:8080/burn & wait")
                time.sleep(11)
                sent = [r for r in seen("/v1development/profiles")]
                assert sent and all(r["status"] == 200 for r in sent), [(r["status"], r["bytes"]) for r in sent]
                text = json.dumps([r["body"] for r in sent])
                missing = [w for w in ["burnNode", "burnGo", '"k8s.deployment.name"', '"web"', '"api"'] if w not in text]
                assert not missing, missing
            until(profiled, 90)

        with subtest("rat refused nothing"):
            refused = [(r["path"], r["status"], r["bytes"]) for p in ["/v1/traces", "/v1development/profiles"] for r in seen(p) if r["status"] != 200]
            assert not refused, refused
    finally:
        logs()
        machine.succeed(f"curl -sSf http://{rat}:7410/seen > /tmp/seen.json")
        machine.copy_from_machine("/tmp/seen.json", "")
  '';
}
