# Python sandbox image for CollabSpace execution engine
# Pinned to specific Python 3.11 release on Debian Bookworm slim (no :latest)
FROM python:3.11.8-slim-bookworm

WORKDIR /app

# Install popular scientific, data, math, and testing Python libraries for offline sandbox runs
RUN pip install --no-cache-dir \
    numpy==1.26.4 \
    pandas==2.2.2 \
    sympy==1.13.1 \
    scipy==1.13.1 \
    matplotlib==3.9.0 \
    networkx==3.3 \
    requests==2.32.3 \
    pytest==8.3.2

# Create a non-root user for security
RUN groupadd -r sandbox && useradd -r -g sandbox -d /app -s /sbin/nologin sandbox

# Give sandbox user write access to /tmp only
RUN chmod 1777 /tmp

ENV MPLBACKEND=Agg \
    MPLCONFIGDIR=/tmp/matplotlib \
    HOME=/tmp \
    OPENBLAS_NUM_THREADS=1 \
    OMP_NUM_THREADS=1 \
    NUMEXPR_NUM_THREADS=1

USER sandbox

CMD ["sh"]
