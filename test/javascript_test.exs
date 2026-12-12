defmodule LushView.JavaScriptTest do
  use ExUnit.Case, async: true

  for script <- Path.wildcard(Path.join(__DIR__, "browser/*.mjs")) do
    @external_resource script
    test "JavaScript #{Path.basename(script)}" do
      node = System.find_executable("node")
      assert node, "Node.js is required to run the JavaScript tests"

      {output, status} = System.cmd(node, [unquote(script)], stderr_to_stdout: true)
      assert status == 0, output
    end
  end
end
