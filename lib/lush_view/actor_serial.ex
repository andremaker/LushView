defmodule LushView.ActorSerial do
  @moduledoc false

  # A session separates runtime restarts. Counters fit exactly in JavaScript numbers.
  @max_counter 9_007_199_254_740_991

  def session, do: :crypto.strong_rand_bytes(12) |> Base.encode16(case: :lower)

  def server(session, counter)
      when is_integer(counter) and counter > 0 and counter <= @max_counter,
      do: "0:#{session}:#{counter}"

  def server(_session, _counter), do: raise(ArgumentError, "actor serial counter exhausted")

  def valid?(serial) when is_binary(serial) do
    case Regex.run(~r/\A[01]:[0-9a-f]{24}:([1-9][0-9]{0,15})\z/, serial) do
      [_, counter] -> String.to_integer(counter) <= @max_counter
      _ -> false
    end
  end

  def valid?(_), do: false
end
