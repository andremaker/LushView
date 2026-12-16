const interfaces = new WeakMap()

export function installLushPublicInterface(windowRef = globalThis.window) {
  if (!windowRef || (typeof windowRef !== "object" && typeof windowRef !== "function")) {
    throw new TypeError("LushView requires a browser window")
  }

  const installed = interfaces.get(windowRef)
  if (installed) return installed.api
  if (windowRef.LushView !== undefined) {
    throw new Error("window.LushView is already defined")
  }

  const views = new Map()
  const listeners = new Map()
  const controlHandlers = new Map()

  function publicActor(entry) {
    const state = entry.readState?.(performance.now()) ?? entry.state
    return freezeCopy({
      name: entry.name,
      state,
      config: entry.config,
      server: entry.server,
      controls: entry.controls,
      lastLogicalInput: entry.lastLogicalInput,
    })
  }

  function entriesFor(name, within) {
    const entries = []
    for (const [root, actors] of views) {
      if (within && root !== within) continue
      if (name === undefined) {
        for (const entry of actors.values()) entries.push({root, entry})
      } else if (actors.has(name)) {
        entries.push({root, entry: actors.get(name)})
      }
    }
    return entries
  }

  function emit(type, detail) {
    for (const listener of [...(listeners.get(type) ?? [])]) {
      try {
        listener({type, ...detail})
      } catch (error) {
        globalThis.setTimeout?.(() => { throw error }, 0)
      }
    }
  }

  function on(type, listener) {
    if (typeof type !== "string" || type.length === 0) {
      throw new TypeError("event type must be a nonempty string")
    }
    if (typeof listener !== "function") throw new TypeError("event listener must be a function")
    let callbacks = listeners.get(type)
    if (!callbacks) {
      callbacks = new Set()
      listeners.set(type, callbacks)
    }
    callbacks.add(listener)
    return () => off(type, listener)
  }

  function off(type, listener) {
    listeners.get(type)?.delete(listener)
  }

  function routeControl(method, name, args, within) {
    if (typeof name !== "string" || name.length === 0) {
      return {accepted: false, reason: "invalid_control"}
    }

    const matches = []
    for (const [root, handlers] of controlHandlers) {
      if (within && root !== within) continue
      if (typeof handlers[method] !== "function") continue
      if (typeof handlers.supports === "function" && !handlers.supports(method, name)) continue
      matches.push(handlers)
    }

    if (matches.length === 0) return {accepted: false, reason: "unknown_control"}
    if (matches.length > 1) return {accepted: false, reason: "ambiguous"}
    return matches[0][method](name, ...args)
  }

  const api = Object.freeze({
    version: 1,
    actors: Object.freeze({
      get(name, {within} = {}) {
        const matches = entriesFor(name, within)
        return matches.length === 1 ? publicActor(matches[0].entry) : null
      },
      list({within} = {}) {
        return entriesFor(undefined, within).map(({entry}) => publicActor(entry))
      },
    }),
    events: Object.freeze({on, off}),
    controls: Object.freeze({
      trigger(name, {within} = {}) {
        return routeControl("trigger", name, [], within)
      },
      logicalInput(name, actor, logicalInput, {within} = {}) {
        return routeControl("logicalInput", name, [actor, logicalInput], within)
      },
      pointer(name, movement, {within} = {}) {
        return routeControl("pointer", name, [movement], within)
      },
    }),
  })

  Object.defineProperty(windowRef, "LushView", {
    value: api,
    enumerable: true,
    configurable: true,
    writable: false,
  })
  interfaces.set(windowRef, {api, views, listeners, controlHandlers, emit})
  return api
}

export function registerControlHandlers(windowRef, root, handlers) {
  installLushPublicInterface(windowRef)
  if (!root || (typeof root !== "object" && typeof root !== "function")) {
    throw new TypeError("control handlers require a LiveView root")
  }
  if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) {
    throw new TypeError("control handlers must be a map")
  }

  const registry = interfaces.get(windowRef)
  registry.controlHandlers.set(root, handlers)
  return () => {
    if (registry.controlHandlers.get(root) === handlers) registry.controlHandlers.delete(root)
  }
}

export function publishActorState(windowRef, root, actorName, readState, details = {}) {
  const api = installLushPublicInterface(windowRef)
  const registry = interfaces.get(windowRef)
  let actors = registry.views.get(root)
  if (!actors) {
    actors = new Map()
    registry.views.set(root, actors)
  }

  let entry = actors.get(actorName)
  if (!entry) {
    entry = {
      name: actorName,
      state: null,
      config: {},
      server: {},
      controls: {},
      lastLogicalInput: null,
    }
    actors.set(actorName, entry)
  }

  if (typeof readState === "function") entry.readState = readState
  entry.state = entry.readState?.(performance.now()) ?? entry.state
  for (const key of ["config", "server", "controls", "lastLogicalInput"]) {
    if (Object.hasOwn(details, key)) entry[key] = copy(details[key])
  }

  registry.emit("actor:update", {
    root,
    actor: api.actors.get(actorName, {within: root}),
  })
}

export function removeActorState(windowRef, root, name) {
  const registry = interfaces.get(windowRef)
  const actors = registry?.views.get(root)
  if (!actors?.delete(name)) return false
  registry.emit("actor:remove", {root, name})
  return true
}

export function removeActorView(windowRef, root) {
  const registry = interfaces.get(windowRef)
  const actors = registry?.views.get(root)
  if (!actors) return
  registry.views.delete(root)
  registry.controlHandlers.delete(root)
  for (const name of actors.keys()) registry.emit("actor:remove", {root, name})
}

function copy(value) {
  if (Array.isArray(value)) return value.map(copy)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]))
  }
  return value
}

function freezeCopy(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(freezeCopy))
  if (value && typeof value === "object") {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freezeCopy(item)])))
  }
  return value
}
