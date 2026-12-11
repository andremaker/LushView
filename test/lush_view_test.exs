defmodule LushViewTest do
  use ExUnit.Case
  doctest LushView

  test "greets the world" do
    assert LushView.hello() == :world
  end
end
