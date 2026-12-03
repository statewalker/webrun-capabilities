// The node-style environment a QuickJS guest runs in, as guest source: `require` (`fs`,
// `fs/promises`, `path`, relative and absolute files), `process`, `console`, timers, a small
// `Buffer`, `TextEncoder` and `TextDecoder`. Every file operation goes to the host's `__lc`
// functions, which the bootstrap takes off the global object first; errors come back with a
// `code` and leave here as Node's errors (`EACCES: permission denied, open '/x'`).
//
// The host drives the run through `globalThis.__lightContainer` (`main`, `nextTimer`,
// `fireTimers`). Guest code can reach it too; it holds nothing the guest doesn't already have.
//
// Written without template literals so it can live in this string.
export const GUEST_NODE = String.raw`(function () {
"use strict";
var host = globalThis.__lc;
delete globalThis.__lc;

var ERRORS = {
  EACCES: [-13, "permission denied"],
  EPERM: [-1, "operation not permitted"],
  ENOENT: [-2, "no such file or directory"],
  EEXIST: [-17, "file already exists"],
  ENOTDIR: [-20, "not a directory"],
  EISDIR: [-21, "illegal operation on a directory"],
  ENOTEMPTY: [-39, "directory not empty"],
  EROFS: [-30, "read-only file system"],
  EXDEV: [-18, "cross-device link not permitted"],
  EINVAL: [-22, "invalid argument"],
  EBADF: [-9, "bad file descriptor"],
  ESPIPE: [-29, "invalid seek"],
  ENOSYS: [-38, "function not implemented"],
  EIO: [-5, "i/o error"]
};

function fsError(code, syscall, path, dest) {
  var known = ERRORS[code] || ERRORS.EIO;
  var message = code + ": " + known[1] + ", " + syscall;
  if (path !== undefined) message += " '" + path + "'";
  if (dest !== undefined) message += " -> '" + dest + "'";
  var error = new Error(message);
  error.errno = known[0];
  error.code = code;
  error.syscall = syscall;
  if (path !== undefined) error.path = path;
  if (dest !== undefined) error.dest = dest;
  return error;
}

// Runs a host call; a refusal or failure (an error with an errno-style code) becomes Node's.
function call(syscall, path, fn, dest) {
  try {
    return fn();
  } catch (error) {
    if (error && typeof error.code === "string" && /^E[A-Z]+$/.test(error.code))
      throw fsError(error.code, syscall, path, dest);
    throw error;
  }
}

// --- text and bytes -----------------------------------------------------------------------

function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function TextEncoder() {}
TextEncoder.prototype.encoding = "utf-8";
TextEncoder.prototype.encode = function (text) {
  return new Uint8Array(host.encode(String(text === undefined ? "" : text)));
};
function TextDecoder() {}
TextDecoder.prototype.encoding = "utf-8";
TextDecoder.prototype.decode = function (bytes) {
  if (bytes === undefined) return "";
  if (bytes instanceof ArrayBuffer) return host.decode(bytes);
  return host.decode(toArrayBuffer(bytes));
};
globalThis.TextEncoder = TextEncoder;
globalThis.TextDecoder = TextDecoder;

class Buffer extends Uint8Array {
  static from(value, encoding) {
    if (typeof value === "string") {
      if (encoding && encoding !== "utf8" && encoding !== "utf-8")
        throw new TypeError("Buffer.from: only utf8 is supported");
      var bytes = new Uint8Array(host.encode(value));
      return new Buffer(bytes.buffer, 0, bytes.length);
    }
    if (value instanceof ArrayBuffer) return new Buffer(value);
    var copy = new Buffer(value.length);
    copy.set(value);
    return copy;
  }
  static alloc(size) {
    return new Buffer(size);
  }
  static isBuffer(value) {
    return value instanceof Buffer;
  }
  static concat(list) {
    var total = 0;
    for (var i = 0; i < list.length; i++) total += list[i].length;
    var out = new Buffer(total);
    var at = 0;
    for (var j = 0; j < list.length; j++) {
      out.set(list[j], at);
      at += list[j].length;
    }
    return out;
  }
  toString(encoding) {
    if (encoding && encoding !== "utf8" && encoding !== "utf-8")
      throw new TypeError("Buffer.toString: only utf8 is supported");
    return host.decode(toArrayBuffer(this));
  }
}
globalThis.Buffer = Buffer;

function toBytes(data) {
  if (typeof data === "string") return host.encode(data);
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return toArrayBuffer(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return host.encode(String(data));
}

function encodingOf(options) {
  if (typeof options === "string") return options;
  return options && options.encoding ? options.encoding : null;
}

// --- path -----------------------------------------------------------------------------------

function normalizeParts(path) {
  var out = [];
  var parts = path.split("/");
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out;
}

var path = {
  sep: "/",
  delimiter: ":",
  isAbsolute: function (p) {
    return String(p).charAt(0) === "/";
  },
  normalize: function (p) {
    p = String(p);
    if (p === "") return ".";
    var absolute = p.charAt(0) === "/";
    var trailing = p.charAt(p.length - 1) === "/";
    var out = [];
    var parts = p.split("/");
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (out.length && out[out.length - 1] !== "..") out.pop();
        else if (!absolute) out.push("..");
      } else out.push(part);
    }
    var joined = (absolute ? "/" : "") + out.join("/");
    if (joined === "") return absolute ? "/" : ".";
    return trailing && joined !== "/" ? joined + "/" : joined;
  },
  join: function () {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) if (arguments[i] !== "") parts.push(String(arguments[i]));
    return parts.length ? path.normalize(parts.join("/")) : ".";
  },
  resolve: function () {
    var resolved = "";
    for (var i = arguments.length - 1; i >= -1 && resolved.charAt(0) !== "/"; i--) {
      var part = i >= 0 ? String(arguments[i]) : process.cwd();
      if (part !== "") resolved = resolved ? part + "/" + resolved : part;
    }
    return "/" + normalizeParts(resolved).join("/");
  },
  dirname: function (p) {
    p = String(p);
    var parts = normalizeParts(p);
    var absolute = p.charAt(0) === "/";
    parts.pop();
    if (!parts.length) return absolute ? "/" : ".";
    return (absolute ? "/" : "") + parts.join("/");
  },
  basename: function (p, ext) {
    var parts = normalizeParts(String(p));
    var base = parts.length ? parts[parts.length - 1] : "";
    if (ext && base.slice(-ext.length) === ext && base !== ext) base = base.slice(0, -ext.length);
    return base;
  },
  extname: function (p) {
    var base = path.basename(p);
    var dot = base.lastIndexOf(".");
    return dot <= 0 ? "" : base.slice(dot);
  },
  relative: function (from, to) {
    var a = normalizeParts(path.resolve(from));
    var b = normalizeParts(path.resolve(to));
    var i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    var up = [];
    for (var j = i; j < a.length; j++) up.push("..");
    return up.concat(b.slice(i)).join("/");
  },
  parse: function (p) {
    var base = path.basename(p);
    var ext = path.extname(p);
    return {
      root: path.isAbsolute(p) ? "/" : "",
      dir: path.dirname(p),
      base: base,
      ext: ext,
      name: ext ? base.slice(0, -ext.length) : base
    };
  }
};
path.posix = path;

// --- fs -------------------------------------------------------------------------------------

function abs(p) {
  if (typeof URL !== "undefined" && p instanceof URL) p = p.pathname;
  return path.resolve(String(p));
}

function Stats(entry) {
  this.size = entry.size;
  this.mtimeMs = entry.mtimeMs;
  this.mtime = new Date(entry.mtimeMs);
  this.mode = entry.kind === "directory" ? 16877 : 33188;
  this._kind = entry.kind;
}
Stats.prototype.isFile = function () {
  return this._kind === "file";
};
Stats.prototype.isDirectory = function () {
  return this._kind === "directory";
};
Stats.prototype.isSymbolicLink = function () {
  return false;
};

function Dirent(name, kind, parentPath) {
  this.name = name;
  this.parentPath = parentPath;
  this.path = parentPath;
  this._kind = kind;
}
Dirent.prototype.isFile = function () {
  return this._kind === "file";
};
Dirent.prototype.isDirectory = function () {
  return this._kind === "directory";
};
Dirent.prototype.isSymbolicLink = function () {
  return false;
};

function statOrUndefined(p, syscall) {
  var entry = call(syscall, p, function () {
    return host.stat(p);
  });
  return entry === null ? undefined : entry;
}

var fs = {
  constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
  existsSync: function (p) {
    try {
      return statOrUndefined(abs(p), "stat") !== undefined;
    } catch (error) {
      return false;
    }
  },
  statSync: function (p, options) {
    var target = abs(p);
    var entry = statOrUndefined(target, "stat");
    if (!entry) {
      if (options && options.throwIfNoEntry === false) return undefined;
      throw fsError("ENOENT", "stat", target);
    }
    return new Stats(entry);
  },
  accessSync: function (p) {
    fs.statSync(p);
  },
  readFileSync: function (p, options) {
    var encoding = encodingOf(options);
    var bytes;
    if (p === 0 || p === "/dev/stdin") {
      bytes = host.stdin();
    } else {
      var target = abs(p);
      bytes = call("open", target, function () {
        return host.readFile(target);
      });
    }
    return encoding ? host.decode(bytes) : new Buffer(bytes);
  },
  writeFileSync: function (p, data, options) {
    var target = abs(p);
    var flag = options && typeof options === "object" && options.flag;
    var content = toBytes(data);
    if (flag === "a") {
      var existing = statOrUndefined(target, "open");
      if (existing) {
        var before = new Uint8Array(call("open", target, function () {
          return host.readFile(target);
        }));
        var added = new Uint8Array(content);
        var joined = new Uint8Array(before.length + added.length);
        joined.set(before);
        joined.set(added, before.length);
        content = joined.buffer;
      }
    }
    call("open", target, function () {
      host.writeFile(target, content);
    });
  },
  appendFileSync: function (p, data, options) {
    fs.writeFileSync(p, data, { flag: "a", encoding: encodingOf(options) });
  },
  copyFileSync: function (from, to) {
    fs.writeFileSync(to, fs.readFileSync(from));
  },
  readdirSync: function (p, options) {
    var target = abs(p);
    var entries = call("scandir", target, function () {
      return host.readdir(target);
    });
    if (options && options.withFileTypes) {
      return entries.map(function (e) {
        return new Dirent(e.name, e.kind, target);
      });
    }
    return entries.map(function (e) {
      return e.name;
    });
  },
  mkdirSync: function (p, options) {
    var target = abs(p);
    var recursive = options && typeof options === "object" && options.recursive;
    var existing = statOrUndefined(target, "mkdir");
    if (existing) {
      if (recursive && existing.kind === "directory") return undefined;
      throw fsError("EEXIST", "mkdir", target);
    }
    var parent = path.dirname(target);
    if (parent !== target) {
      var parentEntry = statOrUndefined(parent, "mkdir");
      if (!parentEntry) {
        if (!recursive) throw fsError("ENOENT", "mkdir", target);
        fs.mkdirSync(parent, { recursive: true });
      } else if (parentEntry.kind !== "directory") {
        throw fsError("ENOTDIR", "mkdir", target);
      }
    }
    call("mkdir", target, function () {
      host.mkdir(target);
    });
    return recursive ? target : undefined;
  },
  unlinkSync: function (p) {
    var target = abs(p);
    var entry = statOrUndefined(target, "unlink");
    if (!entry) throw fsError("ENOENT", "unlink", target);
    if (entry.kind === "directory") throw fsError("EISDIR", "unlink", target);
    call("unlink", target, function () {
      host.remove(target);
    });
  },
  rmdirSync: function (p) {
    var target = abs(p);
    call("rmdir", target, function () {
      host.remove(target);
    });
  },
  rmSync: function (p, options) {
    var target = abs(p);
    var entry = statOrUndefined(target, "rm");
    if (!entry) {
      if (options && options.force) return;
      throw fsError("ENOENT", "rm", target);
    }
    if (entry.kind === "directory") {
      if (!(options && options.recursive)) throw fsError("EISDIR", "rm", target);
      var names = fs.readdirSync(target);
      for (var i = 0; i < names.length; i++) fs.rmSync(path.join(target, names[i]), options);
    }
    call("rm", target, function () {
      host.remove(target);
    });
  },
  renameSync: function (from, to) {
    var source = abs(from);
    var target = abs(to);
    call("rename", source, function () {
      host.rename(source, target);
    }, target);
  }
};
fs.lstatSync = fs.statSync;

// fs.promises and the callback API, over the synchronous calls (each still one host operation).
var promises = {};
var SYNC_NAMES = [
  "stat", "lstat", "access", "readFile", "writeFile", "appendFile", "copyFile", "readdir",
  "mkdir", "unlink", "rmdir", "rm", "rename"
];
SYNC_NAMES.forEach(function (name) {
  var sync = fs[name + "Sync"];
  promises[name] = function () {
    var args = arguments;
    return new Promise(function (resolve) {
      resolve(sync.apply(fs, args));
    });
  };
  fs[name] = function () {
    var args = Array.prototype.slice.call(arguments);
    var callback = typeof args[args.length - 1] === "function" ? args.pop() : function () {};
    promises[name].apply(null, args).then(
      function (value) {
        callback(null, value);
      },
      function (error) {
        callback(error);
      }
    );
  };
});
fs.exists = function (p, callback) {
  Promise.resolve().then(function () {
    callback(fs.existsSync(p));
  });
};
fs.promises = promises;

// --- process, console -----------------------------------------------------------------------

function Exit() {}

var cwd = host.cwd;
var exitCode;
var process = {
  argv: host.argv.slice(),
  env: host.env,
  platform: "linux",
  version: "v0.0.0-light-container",
  versions: {},
  pid: 1,
  cwd: function () {
    return cwd;
  },
  chdir: function (dir) {
    var target = abs(dir);
    var entry = statOrUndefined(target, "chdir");
    if (!entry) throw fsError("ENOENT", "chdir", target);
    if (entry.kind !== "directory") throw fsError("ENOTDIR", "chdir", target);
    cwd = target;
  },
  exit: function (code) {
    host.exit(code === undefined ? (exitCode === undefined ? 0 : exitCode) : Number(code) | 0);
    throw new Exit();
  },
  stdout: {
    write: function (chunk) {
      host.write(1, typeof chunk === "string" ? chunk : host.decode(toBytes(chunk)));
      return true;
    }
  },
  stderr: {
    write: function (chunk) {
      host.write(2, typeof chunk === "string" ? chunk : host.decode(toBytes(chunk)));
      return true;
    }
  },
  nextTick: function (fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    Promise.resolve().then(function () {
      fn.apply(null, args);
    });
  },
  hrtime: {
    bigint: function () {
      return BigInt(Math.round(Date.now() * 1e6));
    }
  },
  on: function () {
    return process;
  }
};
Object.defineProperty(process, "exitCode", {
  get: function () {
    return exitCode;
  },
  set: function (value) {
    exitCode = value === undefined ? undefined : Number(value) | 0;
    host.setExitCode(exitCode === undefined ? 0 : exitCode);
  }
});
globalThis.process = process;

var IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function inspect(value, depth, seen) {
  if (typeof value === "string") return depth === 0 ? value : "'" + value.replace(/'/g, "\\'") + "'";
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "function") return "[Function: " + (value.name || "(anonymous)") + "]";
  if (typeof value === "bigint") return String(value) + "n";
  if (typeof value !== "object") return String(value);
  if (value instanceof Error) return value.stack ? String(value) + "\n" + value.stack.replace(/\n$/, "") : String(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof RegExp) return String(value);
  if (seen.indexOf(value) >= 0) return "[Circular]";
  var level = depth === 0 ? 0 : depth;
  if (level > 2) return Array.isArray(value) ? "[Array]" : "[Object]";
  seen = seen.concat([value]);
  var items;
  if (ArrayBuffer.isView(value)) {
    items = Array.prototype.slice.call(value, 0, 50).map(String);
    var name = value instanceof Buffer ? "Buffer" : value.constructor.name;
    return name + "(" + value.length + ") [" + (items.length ? " " + items.join(", ") + " " : "") + "]";
  }
  if (Array.isArray(value)) {
    items = value.map(function (item) {
      return inspect(item, level + 1, seen);
    });
    return items.length ? "[ " + items.join(", ") + " ]" : "[]";
  }
  if (value instanceof Map) {
    items = [];
    value.forEach(function (v, k) {
      items.push(inspect(k, level + 1, seen) + " => " + inspect(v, level + 1, seen));
    });
    return "Map(" + value.size + ") {" + (items.length ? " " + items.join(", ") + " " : "") + "}";
  }
  if (value instanceof Set) {
    items = [];
    value.forEach(function (v) {
      items.push(inspect(v, level + 1, seen));
    });
    return "Set(" + value.size + ") {" + (items.length ? " " + items.join(", ") + " " : "") + "}";
  }
  items = Object.keys(value).map(function (key) {
    return (IDENTIFIER.test(key) ? key : "'" + key + "'") + ": " + inspect(value[key], level + 1, seen);
  });
  return items.length ? "{ " + items.join(", ") + " }" : "{}";
}

function format(args) {
  var out = [];
  for (var i = 0; i < args.length; i++) out.push(inspect(args[i], 0, []));
  return out.join(" ") + "\n";
}

function printer(fd) {
  return function () {
    host.write(fd, format(arguments));
  };
}
globalThis.console = {
  log: printer(1),
  info: printer(1),
  debug: printer(1),
  warn: printer(2),
  error: printer(2),
  trace: printer(2),
  dir: function (value) {
    host.write(1, inspect(value, 1, []) + "\n");
  }
};

// --- timers ---------------------------------------------------------------------------------

var timers = [];
var nextTimerId = 1;

function addTimer(fn, ms, args, repeat) {
  if (typeof fn !== "function") throw new TypeError("The callback must be a function");
  var delay = Math.max(0, Number(ms) || 0);
  var timer = { id: nextTimerId++, at: Date.now() + delay, delay: delay, fn: fn, args: args, repeat: repeat };
  timers.push(timer);
  return timer.id;
}

function clearTimer(id) {
  if (id && typeof id === "object") id = id.id;
  timers = timers.filter(function (t) {
    return t.id !== id;
  });
}

globalThis.setTimeout = function (fn, ms) {
  return addTimer(fn, ms, Array.prototype.slice.call(arguments, 2), false);
};
globalThis.setInterval = function (fn, ms) {
  return addTimer(fn, ms, Array.prototype.slice.call(arguments, 2), true);
};
globalThis.setImmediate = function (fn) {
  return addTimer(fn, 0, Array.prototype.slice.call(arguments, 1), false);
};
globalThis.clearTimeout = clearTimer;
globalThis.clearInterval = clearTimer;
globalThis.clearImmediate = clearTimer;
if (typeof globalThis.queueMicrotask !== "function") {
  globalThis.queueMicrotask = function (fn) {
    Promise.resolve().then(fn);
  };
}

// --- require --------------------------------------------------------------------------------

var builtins = {
  fs: fs,
  "fs/promises": promises,
  path: path,
  "path/posix": path,
  process: process,
  buffer: { Buffer: Buffer },
  timers: {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    setImmediate: globalThis.setImmediate,
    clearTimeout: clearTimer,
    clearInterval: clearTimer,
    clearImmediate: clearTimer
  },
  util: { inspect: function (v) { return inspect(v, 1, []); }, format: function () { return format(arguments).slice(0, -1); } }
};

var cache = {};

function isFile(p) {
  var entry = statOrUndefined(p, "stat");
  return entry !== undefined && entry.kind === "file";
}

function resolveModule(request, fromDir) {
  var base = path.resolve(fromDir, request);
  var candidates = [base, base + ".js", base + ".cjs", base + ".json", base + "/index.js", base + "/index.json"];
  for (var i = 0; i < candidates.length; i++) if (isFile(candidates[i])) return candidates[i];
  var error = new Error("Cannot find module '" + request + "'");
  error.code = "MODULE_NOT_FOUND";
  throw error;
}

function load(filename) {
  if (cache[filename]) return cache[filename].exports;
  var source = fs.readFileSync(filename, "utf8");
  var module = { exports: {}, filename: filename, id: filename, loaded: false };
  cache[filename] = module;
  if (filename.slice(-5) === ".json") {
    module.exports = JSON.parse(source);
  } else {
    run(source, filename, module);
  }
  module.loaded = true;
  return module.exports;
}

function makeRequire(dir) {
  var req = function (request) {
    var name = String(request);
    if (name.slice(0, 5) === "node:") name = name.slice(5);
    if (Object.prototype.hasOwnProperty.call(builtins, name)) return builtins[name];
    if (name.charAt(0) === "." || name.charAt(0) === "/") return load(resolveModule(name, dir));
    var error = new Error("Cannot find module '" + request + "'");
    error.code = "MODULE_NOT_FOUND";
    throw error;
  };
  req.resolve = function (request) {
    return resolveModule(request, dir);
  };
  req.cache = cache;
  return req;
}

function run(source, filename, module) {
  if (source.slice(0, 2) === "#!") source = "//" + source.slice(2);
  var dir = filename === "[eval]" ? process.cwd() : path.dirname(filename);
  var fn = new Function("exports", "require", "module", "__filename", "__dirname", source + "\n//# sourceURL=" + filename);
  fn.call(module.exports, module.exports, makeRequire(dir), module, filename, dir);
}

globalThis.__lightContainer = {
  main: function () {
    var argv = host.argv;
    if (argv[1] === "-e" || argv[1] === "--eval") {
      process.argv = [argv[0]].concat(argv.slice(3));
      run(String(argv[2] || ""), "[eval]", { exports: {} });
    } else if (argv.length > 1) {
      var entry = path.resolve(argv[1]);
      process.argv = [argv[0], entry].concat(argv.slice(2));
      load(resolveModule(entry, "/"));
    }
  },
  nextTimer: function () {
    if (!timers.length) return -1;
    var at = Infinity;
    for (var i = 0; i < timers.length; i++) if (timers[i].at < at) at = timers[i].at;
    return Math.max(0, at - Date.now());
  },
  fireTimers: function () {
    var now = Date.now();
    var due = timers.filter(function (t) {
      return t.at <= now;
    }).sort(function (a, b) {
      return a.at - b.at || a.id - b.id;
    });
    for (var i = 0; i < due.length; i++) {
      var timer = due[i];
      if (timers.indexOf(timer) < 0) continue;
      if (timer.repeat) timer.at = Date.now() + Math.max(1, timer.delay);
      else clearTimer(timer.id);
      timer.fn.apply(null, timer.args);
    }
  }
};
})();
`;
