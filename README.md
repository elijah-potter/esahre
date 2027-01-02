<h1 align="center">ESAHRE</h1>

<p align="center">Elijah's Super Awesome Hermes Review Extension</p>

<p align="center">
  <img src="./code-stream.svg" alt="Code streaming to Hermes">
</p>

_The text below comes from [the original ESAHRE blog post](https://elijahpotter.dev/articles/esahre)._

In my recent experiments with [Hermes](https://elijahpotter.dev/articles/hermes-is-actually-good), I've been trying to find ways to apply some of [Poteto's lessons](https://elijahpotter.dev/articles/poteto-is-right) to my work on Harper.
I have arrived at a flexible and extensible solution called ESAHRE (short for Elijah's Super Awesome Hermes Review Extension).

ESAHRE is a Chrome Extension that inserts itself on GitHub pages relevant to issue triage and PR review to surface your Hermes agent right were you need it most.
It's built to assume that your agent is already authenticated with your GitHub account. To use ESAHRE, it's assumed you agent can read PRs.

![ESAHRE adds Review with Hermes and Diagnose Actions buttons to a Harper pull request on GitHub.](./docs/images/esahre-review.png)

I personally do not use it to review ALL the code that enters my inbox. Instead, I use it to check whether a PR conforms to my guidelines and to check for code correctness in the ways a static analyzer cannot.
