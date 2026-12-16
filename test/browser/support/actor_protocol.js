// Fixtures for tests of simulation and input behavior. Each simulated server
// publishes an explicit creation before subsequent samples for that actor.
import {createActorAdapter as createRuntimeAdapter} from "../../../priv/static/assets/js/lush_actor_runtime.js"
import {createLushActorHook as createRuntimeHook} from "../../../priv/static/assets/js/lush_actor_hook.js"

export const fixtureSession = "aaaaaaaaaaaaaaaaaaaaaaaa"
export const fixtureSerial = `0:${fixtureSession}:1`

function protocol() {
  const serials = new Map()
  let counter = 0
  function serial(actor) { return serials.get(actor) ?? null }
  function create(actor) {
    if (!serials.has(actor)) serials.set(actor, `0:${fixtureSession}:${++counter}`)
    return serial(actor)
  }
  function controls(record) {
    if (!record) return record
    return Object.fromEntries(Object.entries(record).map(([name, control]) => [name, {
      ...control,
      ...(control.inputs ? {inputs: control.inputs.map(input => ({...input, serial: input.serial ?? serial(input.actor)}))} : {}),
      ...(control.courses ? {courses: control.courses.map(course => ({...course, serial: course.serial ?? serial(course.actor)}))} : {}),
    }]))
  }
  function snapshot(sample) {
    const created = !serial(sample.actor)
    const identity = create(sample.actor)
    return {...sample, serial: sample.serial ?? identity, ...(created ? {created: true} : {}),
      ...(sample.controls ? {controls: controls(sample.controls)} : {})}
  }
  return {serial, create, controls, snapshot, remove: actor => serials.delete(actor)}
}

export function createActorAdapter(options) {
  const runtime = createRuntimeAdapter(options)
  const wire = protocol()
  runtime.reset(fixtureSession)
  return {...runtime,
    attachActor(actor, config) {
      return runtime.attachActor(actor, {...config, serial: wire.create(actor)})
    },
    receiveSnapshot(sample, options) {
      // Locally attached actors already have an identity, too.
      const serial = runtime.getSerial(sample.actor)
      return runtime.receiveSnapshot(serial ? {...sample, serial, ...(sample.controls ? {
        controls: wire.controls(sample.controls),
      } : {})} : wire.snapshot(sample), options)
    },
  }
}

export function createLushActorHook(options) {
  const lifecycle = createRuntimeHook(options)
  return {...lifecycle, mounted() {
    const wire = protocol()
    const handle = this.handleEvent
    let initialize
    this.handleEvent = function(name, callback) {
      if (name === "lush:actor_runtime_initialized") initialize = callback
      if (name === "lush:actor_snapshot") {
        const original = callback
        callback = sample => original(wire.snapshot(sample))
      } else if (name === "lush:actor_controls") {
        const original = callback
        callback = update => original({...update, serial: update.serial ?? wire.serial(update.actor),
          ...(update.controls ? {controls: wire.controls(update.controls)} : {})})
      } else if (name === "lush:actor_removed") {
        const original = callback
        callback = update => {
          const serial = update.serial ?? wire.serial(update.actor)
          original({...update, serial})
          if (serial === wire.serial(update.actor)) wire.remove(update.actor)
        }
      }
      return handle.call(this, name, callback)
    }
    try { lifecycle.mounted.call(this) } finally { this.handleEvent = handle }
    initialize?.({session: fixtureSession})
  }}
}

export function stampComposition(value) {
  const record = typeof value === "string" ? JSON.parse(value) : value
  return JSON.stringify(Object.fromEntries(Object.entries(record).map(([target, parts]) => [target,
    parts.map(part => part && typeof part === "object" && part.actor
      ? {...part, serial: part.serial ?? fixtureSerial} : part)])))
}
