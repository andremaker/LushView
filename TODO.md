- access changing user inputs convention to:
``` elixir
    user_controls: [
         mouse_position(
           [{:note, :vector, :position}, {:cursor, :vector, :position}],
           mode: :target,
           name: :drag_object
         ),
         mouse_delta(
           {:note, :vector, :position},
           name: :throw_object
         )
       ]
    
```
    so its basically an user_inputs key with functions to convey what kind of control it is, then its params inside, with the targets as the first argument, and opts as second. Name is optional, as you don't always need to use it in a specific place

- change per browser mouse event push to server, to push only on ticks

- [x] Maintain an actor-to-element registry and parsed binding cache; rebuild on LiveView refresh and observe client-side metadata/DOM changes.

- Inspect how multiple factors affecting the same attribute rate should compose, including how a delta input should remove only its own control's contribution from the total rate.

- [x] Remove redundant `data-lush-actor` metadata from inferred compositions; actor identity is carried by composition parts.

- Associate assigns and HTML elements directly from HEEx compiler information.
- [x] Support actor provenance through slot attributes and direct actor-map spreads.
- Support dynamic spreads from ordinary maps and slot arguments.
- Define coexistence and precedence for explicit and inferred bindings.
- Avoid redundant per-element actor metadata when compositions identify actors.
- Verify that LiveView patches update binding metadata when relevant assigns change.
- Detect component calls that pass actor-backed values to components that do not use `~L`.
- Investigate intermediate-variable provenance and derived expressions.
- Verify compatibility with every supported Phoenix LiveView version.
