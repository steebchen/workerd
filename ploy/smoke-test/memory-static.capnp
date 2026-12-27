using Workerd = import "/workerd/workerd.capnp";
# A Worker from the config has no limit of its own. When it fills its heap the process ends, and the
# log has to say whose heap it was.
const config :Workerd.Config = (
  services = [ (name = "static-hog", worker = .hog) ],
  sockets = [ (name = "http", address = "127.0.0.1:8082", http = (), service = "static-hog") ],
  v8Flags = [ "--max-old-space-size=100" ]
);
const hog :Workerd.Worker = (
  modules = [ (name = "hog.js", esModule = embed "memory-hog.js") ],
  compatibilityDate = "2025-09-15"
);
