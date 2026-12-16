defmodule LushView.MixProject do
  use Mix.Project

  def project do
    [
      app: :lush_view,
      version: "0.1.0",
      elixir: "~> 1.19",
      name: "LushView",
      description: "Latency-aware state synchronization for Phoenix LiveView.",
      source_url: "https://github.com/andremaker/LushView",
      start_permanent: Mix.env() == :prod,
      deps: deps(),
      package: [
        files: ~w(lib priv docs mix.exs README.md .formatter.exs),
        links: %{"GitHub" => "https://github.com/andremaker/LushView"}
      ],
      docs: [
        main: "readme",
        extras: ["README.md", {"docs/animation-rendering.md", title: "Actor Rendering"}]
      ]
    ]
  end

  # Run "mix help compile.app" to learn about applications.
  def application do
    [
      extra_applications: [:logger, :crypto]
    ]
  end

  # Run "mix help deps" to learn about dependencies.
  defp deps do
    [
      {:phoenix_live_view, ">= 0.18.12"},
      {:ex_doc, "~> 0.40", only: :dev, runtime: false}
    ]
  end
end
