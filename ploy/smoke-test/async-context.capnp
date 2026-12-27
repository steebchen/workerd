using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  v8Flags = ["--expose-gc"],
  services = [
    (name = "main", worker = (
      modules = [
        (name = "main.js", esModule = embed "async-context-main.js"),
        (name = "app.txt", text = embed "async-context-app.js"),
      ],
      compatibilityDate = "2025-09-15",
      bindings = [
        (name = "loader", workerLoader = ()),
        (name = "assets", service = "assets"),
      ],
      tails = ["assets"]
    )),
    (name = "assets", worker = (
      modules = [ (name = "assets.js", esModule = embed "async-context-assets.js") ],
      compatibilityDate = "2025-09-15"
    )),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:8082", http = (), service = "main") ]
);
