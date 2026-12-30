class Testmcpy < Formula
  include Language::Python::Virtualenv

  desc "MCP Testing Framework - Test LLM tool calling with MCP services"
  homepage "https://github.com/preset-io/testmcpy"
  url "https://files.pythonhosted.org/packages/4f/41/0c747aea6008afa6ec06a168d9bda5dd15c21b4003d6a128a2e2be02f984/testmcpy-0.11.26.tar.gz"
  sha256 "2170a4ff43265b052ed33e028a2d40ba5299dd87ccde6b38132744aeb58e89bc"
  license "Apache-2.0"

  depends_on "python@3.11"

  def install
    virtualenv_install_with_resources
  end

  test do
    assert_match "MCP Testing Framework", shell_output("#{bin}/testmcpy --help")
  end
end
