from pathlib import Path

import yaml


def test_research_stack_compose_configuration() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    compose_path = repo_root / "docker/research-stack/docker-compose.yml"
    compose_text = compose_path.read_text()
    compose = yaml.safe_load(compose_text)

    assert "searxng" not in compose["services"]
    assert {"valkey", "crawl4ai"} <= compose["services"].keys()
    assert compose["services"]["crawl4ai"]["ports"][0].startswith("127.0.0.1:")
    assert "ports" not in compose["services"]["valkey"]
    assert compose["services"]["crawl4ai"]["mem_limit"] == "1536m"
    assert compose["services"]["crawl4ai"]["cpus"] == 1.0
    assert compose["services"]["crawl4ai"]["pids_limit"] == 256
    assert compose["services"]["crawl4ai"]["shm_size"] == "1gb"
    assert compose["services"]["crawl4ai"]["image"] == "unclecode/crawl4ai:0.9.4"
    assert "valkey/valkey:9.2.1" in str(compose["services"]["valkey"]["image"])
