- change user inputs convention to:
``` elixir
    user_inputs: [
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

- Maintain a registry from actors to bound elements and parsed bindings to avoid scanning the root for each actor and reparsing bindings on every animation frame. Keep it synchronized when LiveView patches add, remove, or replace nodes or change bindings, and decide how client-side DOM changes trigger synchronization (observation or an explicit refresh).

- Inspect how multiple factors affecting the same attribute rate should compose, including how a delta input should remove only its own control's contribution from the total rate.

- remove redundant element attribute metadata

- associate assigns and htmls elements directly from heex info
