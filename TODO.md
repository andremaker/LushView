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