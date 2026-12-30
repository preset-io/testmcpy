class Testmcpy < Formula
  include Language::Python::Virtualenv

  desc "MCP Testing Framework - Test LLM tool calling with MCP services"
  homepage "https://github.com/preset-io/testmcpy"
  url "https://files.pythonhosted.org/packages/99/a8/b9253fb6761fdae05b88c7be518026090ef78a3f5e06752660e45d4e2e5e/testmcpy-0.11.24.tar.gz"
  sha256 "6bda443efa0337f07d82f159083c633740911385d281f86754f4e4e065dfcf16"
  license "Apache-2.0"

  depends_on "python@3.11"

  def install
    virtualenv_install_with_resources
  end

  test do
    assert_match "MCP Testing Framework", shell_output("#{bin}/testmcpy --help")
  end
end
