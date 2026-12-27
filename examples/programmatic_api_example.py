"""Run this script from a directory with PNG images in ./runs.

In Jupyter, adapt the paths in one of the nonblocking examples and keep
its process handle. Stop that gallery before reusing its port.

    server = example_local_images()
    # Review the images in your browser.
    server.terminate()
    server.join()
"""

from multiprocessing import Process
from pathlib import Path

import lenslet


def example_blocking() -> None:
    """Keep a script running until Ctrl+C."""
    paths = [str(path) for path in Path("runs").glob("*.png") if path.is_file()]
    if not paths:
        print("Place PNG files in ./runs and run this script again.")
        return
    lenslet.launch({"Run 2": paths}, lenslet.LaunchOptions(blocking=True))


def example_local_images() -> Process | None:
    """Show each named list as a folder."""
    datasets = {
        "Reference": ["runs/step_160.png"],
        "Candidates": ["runs/step_8.png", "runs/step_32.png"],
    }
    return lenslet.launch(datasets)


def example_predictions() -> Process | None:
    """With pandas installed, choose Table order or sort by confidence."""
    import pandas as pd

    predictions = pd.DataFrame({
        "image_path": ["cat.jpg", "dog.jpg"],
        "path": ["Predictions/Cat.jpg", "Predictions/Dog.jpg"],
        "confidence": [0.95, 0.88],
    })
    options = lenslet.TableLaunchOptions(
        source_column="image_path", path_column="path", base_dir="runs"
    )
    return lenslet.launch_table(predictions, options)


def example_s3_images() -> Process | None:
    """Install lenslet[s3] and configure AWS credentials first."""
    datasets = {
        "Production": [
            "s3://my-bucket/images/photo1.jpg",
            "s3://my-bucket/images/photo2.jpg",
        ],
    }
    return lenslet.launch(datasets, lenslet.LaunchOptions(port=7071))


def example_mixed() -> Process | None:
    """Mix local and S3 files in one folder and keep a separate baseline."""
    datasets = {
        "mixed_dataset": [
            "runs/image1.jpg",
            "s3://bucket/image2.jpg",
            "runs/image3.png",
            "s3://bucket/subfolder/image4.jpg",
        ],
        "Baseline": ["runs/baseline.jpg"],
    }
    return lenslet.launch(datasets, lenslet.LaunchOptions(port=7070))


def example_custom_settings() -> Process | None:
    """Use larger thumbnails and show server logs."""
    return lenslet.launch(
        {"Reference": ["runs/step_160.png"]},
        lenslet.LaunchOptions(
            port=8080,
            host="127.0.0.1",
            thumb_size=512,
            thumb_quality=85,
            verbose=True,
        ),
    )


if __name__ == "__main__":
    example_blocking()
