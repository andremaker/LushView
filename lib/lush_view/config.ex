defmodule LushView.Config do
  @moduledoc false

  @default_change_rate_base Application.compile_env(:lush_view, :default_change_rate_base, 10)

  unless is_number(@default_change_rate_base) and
           @default_change_rate_base == @default_change_rate_base and
           abs(@default_change_rate_base) <= 1.7976931348623157e308 and
           @default_change_rate_base > 0 do
    raise ArgumentError, "default_change_rate_base must be a positive finite number"
  end

  def default_change_rate_base, do: @default_change_rate_base
end
